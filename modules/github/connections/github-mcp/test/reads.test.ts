import { describe, expect, it } from "bun:test";
import { GitHub } from "../src/github.js";
import { compactThreads, type Thread } from "../src/review-post.js";
import { accessFor } from "./fake-access.js";

const REF = { owner: "a", repo: "b", number: 5 };
const ok = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
/** A fake GitHub: `route(pathname, url)` answers; anything else is 404. */
const gh = (route: (path: string, url: URL) => Response | undefined) => {
  const impl = (async (input: URL | string) => {
    const url = new URL(String(input));
    return route(url.pathname, url) ?? new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  return new GitHub(accessFor((u, i) => impl(u, i), "gho_test"), impl);
};
const comment = (id: number, at: string, body = "hi") => ({ id, html_url: `u${id}`, user: { login: "x" }, created_at: at, updated_at: at, body });

describe("github_issue_read", () => {
  const comments = [comment(1, "2026-01-01T00:00:00Z"), comment(2, "2026-01-02T00:00:00Z"), comment(3, "2026-01-03T00:00:00Z")];
  const reader = () => gh((path, url) => {
    if (path === "/repos/a/b/issues/5") return ok({ number: 5, state: "open", html_url: "u", title: "t", body: "the body", comments: 3, labels: [], updated_at: "2026-01-03T00:00:00Z" });
    if (path === "/repos/a/b/issues/5/comments") { const s = url.searchParams.get("since"); return ok(comments.filter((c) => !s || c.updated_at >= s)); }
  });

  it("returns the body and comments once, then only what is newer than next_since; a repeat says nothing is new", async () => {
    const first = (await reader().read(REF)) as any;
    expect(first.body).toBe("the body");
    expect(first.comments.map((c: any) => c.id)).toEqual([1, 2, 3]);
    const again = (await reader().read(REF, { since: first.next_since })) as any;
    expect(again.comments).toEqual([]);
    expect(again.body).toBeUndefined();
    expect(again.note).toBe(`no new comments since ${first.next_since}`);
    expect(again.next_since).toBe(first.next_since);
    const mid = (await reader().read(REF, { since: "2026-01-01T00:00:00Z#1" })) as any;
    expect(mid.comments.map((c: any) => c.id)).toEqual([2, 3]);
  });

  it("holds a reply to ~8k characters and names the cursor to continue from instead of cutting", async () => {
    const big = Array.from({ length: 6 }, (_, i) => comment(i + 1, `2026-01-0${i + 1}T00:00:00Z`, "x".repeat(3000)));
    const g = gh((path) => (path.endsWith("/comments") ? ok(big) : ok({ number: 5, state: "open", html_url: "u", title: "t", body: "b", comments: 6, labels: [], updated_at: "2026-01-06T00:00:00Z" })));
    const page = (await g.read(REF)) as any;
    expect(JSON.stringify(page).length).toBeLessThan(9_000);
    expect(page.comments.length).toBe(2);
    expect(page.more).toContain(`since=${page.next_since}`);
    expect(page.next_since).toBe("2026-01-02T00:00:00.000Z#2~2026-01-06T00:00:00.000Z~0");
  });

  it("pages a long body by body_offset, so a capped client can read all of it", async () => {
    const body = Array.from({ length: 3 }, (_, i) => `${i}`.repeat(6_000)).join("");
    const g = gh((path) => (path.endsWith("/comments") ? ok([]) : ok({ number: 5, state: "open", html_url: "u", title: "t", body, comments: 0, labels: [], updated_at: "2026-01-06T00:00:00Z" })));
    const first = (await g.read(REF)) as any;
    expect(first.body).toBe(body.slice(0, 6_000));
    expect(first.body_note).toBe("characters 0–6000 of 18000");
    expect(first.body_more).toBe("call with body_offset: 6000 for the next part");
    expect(first.body_prev).toBeUndefined();
    const second = (await g.read(REF, { body_offset: 6_000 })) as any;
    expect(second.body).toBe(body.slice(6_000, 12_000));
    expect(second.body_prev).toBe("call with body_offset: 0 for the previous part");
    const last = (await g.read(REF, { body_offset: 12_000 })) as any;
    expect(last.body).toBe(body.slice(12_000));
    expect(last.body_more).toBeUndefined();
    expect((await g.read(REF, { full_body: true }) as any).body).toBe(body);
  });
});

describe("github_pr_threads", () => {
  const t = (id: string, resolved: boolean, replies: Thread["replies"] = []): Thread => ({ id, resolved, outdated: false, path: "src/a.ts", line: 3, finding: null, comment: 1, ours: false, author: "alice", body: "first", bot: false, can_resolve: true, url: "u", run: null, replies });
  it("lists unresolved threads compactly (last comment, path:line); include_resolved adds the rest", () => {
    const all = [t("T1", false, [{ id: 2, author: "bob", body: "later" }]), t("T2", true)];
    const out = compactThreads(all) as any;
    expect(out.threads).toEqual([{ id: "T1", comment: 1, at: "src/a.ts:3", author: "alice", first: "first", last: { author: "bob", body: "later" }, replies: 1 }]);
    expect(out.resolved_hidden).toBe(1);
    expect((compactThreads(all, { include_resolved: true }) as any).threads).toHaveLength(2);
  });
});

describe("github_job_log", () => {
  it("returns the failing step's tail by default and pages the whole log with full", async () => {
    const log = `##[group]Run setup\n${"ok\n".repeat(10000)}##[endgroup]\n##[group]Run tests\nlots\n##[error]boom\n##[endgroup]\n##[group]Post\ndone\n`;
    const impl = (async (input: URL | string) => {
      const url = new URL(String(input));
      if (url.hostname === "pipelines.actions.githubusercontent.com") return new Response(log, { status: 200 });
      if (url.pathname.endsWith("/logs")) return new Response(null, { status: 302, headers: { location: "https://pipelines.actions.githubusercontent.com/x" } });
      return ok({ steps: [{ name: "Run tests", conclusion: "failure" }] });
    }) as typeof fetch;
    const g = new GitHub(accessFor((u, i) => impl(u, i), "gho_test"), impl);
    const out = (await g.jobLog("a/b", 9)) as any;
    expect(out.failing_step).toBe("Run tests");
    expect(out.log).toContain("##[error]boom");
    expect(out.log).not.toContain("Run setup");
    const full = (await g.jobLog("a/b", 9, { full: true })) as any;
    expect(full.log.length).toBeLessThanOrEqual(10_000);
    expect(full.more).toContain("page: 2");
  });

  it("keeps the failing step's own nested groups, ending at the next step's header", async () => {
    const log = `##[group]Run setup\nok\n##[endgroup]\n##[group]Run tests\n##[group]suite one\nassert failed at x\n##[endgroup]\n##[group]suite two\nmore\n##[endgroup]\n##[error]boom\n##[endgroup]\n##[group]Post\ndone\n`;
    const impl = (async (input: URL | string) => {
      const url = new URL(String(input));
      if (url.hostname === "pipelines.actions.githubusercontent.com") return new Response(log, { status: 200 });
      if (url.pathname.endsWith("/logs")) return new Response(null, { status: 302, headers: { location: "https://pipelines.actions.githubusercontent.com/x" } });
      return ok({ steps: [{ name: "Run setup", conclusion: "success" }, { name: "Run tests", conclusion: "failure" }, { name: "Post", conclusion: "success" }] });
    }) as typeof fetch;
    const g = new GitHub(accessFor((u, i) => impl(u, i), "gho_test"), impl);
    const out = (await g.jobLog("a/b", 9)) as any;
    expect(out.log).toContain("assert failed at x");
    expect(out.log).toContain("##[error]boom");
    expect(out.log).toContain("suite two");
    expect(out.log).not.toContain("done");
    expect(out.log).not.toContain("Run setup");
  });
});

describe("github_pr_files", () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ filename: `f${i}.ts`, status: "modified", additions: 1, deletions: 0, patch: "p".repeat(4000) }));
  const g = () => gh((path) => (path.endsWith("/files") ? ok(files) : undefined));
  it("lists stats without patches by default; patches come paged by offset", async () => {
    const stats = (await g().prFiles(REF)) as any;
    expect(stats.files).toHaveLength(5);
    expect(stats.files[0]).toEqual({ filename: "f0.ts", status: "modified", additions: 1, deletions: 0 });
    const withPatches = (await g().prFiles(REF, { patches: true })) as any;
    expect(withPatches.files.length).toBeLessThan(5);
    expect(withPatches.more).toBe(`call with offset: ${withPatches.files.length} for the next files`);
    const next = (await g().prFiles(REF, { patches: true, offset: withPatches.files.length })) as any;
    expect(next.files[0].filename).toBe(`f${withPatches.files.length}.ts`);
  });

  it("sizes a stats page by the indented JSON it is emitted as, keeping `more` inside the cap", async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ filename: `${"d".repeat(55)}/${i}.ts`, status: "modified", additions: 1, deletions: 0 }));
    const g = gh((path) => (path.endsWith("/files") ? ok(many) : undefined));
    const page = (await g.prFiles(REF)) as any;
    expect(JSON.stringify(page, null, 2).length).toBeLessThanOrEqual(12_000);
    expect(page.files.length).toBeLessThan(100);
    expect(page.more).toBe(`call with offset: ${page.files.length} for the next files`);
  });
});

describe("github_issue_read reviews", () => {
  const prIssue = { number: 5, state: "open", html_url: "u", title: "t", body: "b", comments: 0, labels: [], updated_at: "2026-01-10T00:00:00Z", pull_request: { url: "p" } };
  const review = (id: number, at: string) => ({ id, user: { login: "x" }, state: "COMMENTED", submitted_at: at, body: `r${id}` });
  // Seven reviews arrive between two reads (more than one reply holds): all are on the API's first page, oldest first.
  const seven = Array.from({ length: 7 }, (_, i) => review(100 + i, `2026-01-0${i + 1}T00:00:00Z`));
  const g = () => gh((path, url) => {
    if (path === "/repos/a/b/issues/5") return ok({ ...prIssue, comments: 0 });
    if (path === "/repos/a/b/pulls/5") return ok({ head: { sha: "abc" }, base: { ref: "main" }, draft: false, merged: false });
    if (path === "/repos/a/b/pulls/5/reviews") {
      const page = Number(url.searchParams.get("page") ?? "1");
      return ok(page === 1 ? seven : []);
    }
    if (path.endsWith("/status")) return ok({ statuses: [] });
    if (path.endsWith("/check-runs")) return ok({ check_runs: [] });
  });

  it("reads every review past six between two reads, and its cursor only passes what it showed", async () => {
    const first = (await g().read(REF)) as any;
    expect(first.pull_request.reviews).toHaveLength(6);
    expect(first.pull_request.reviews.at(-1).submitted_at).toBe("2026-01-06T00:00:00Z");
    expect(first.next_since).toBe("2026-01-10T00:00:00.000Z#0~2026-01-06T00:00:00.000Z~105");
    const rest = (await g().read(REF, { since: first.next_since })) as any;
    expect(rest.pull_request.reviews).toHaveLength(1);
    expect(rest.pull_request.reviews[0].submitted_at).toBe("2026-01-07T00:00:00Z");
    const all = (await g().read(REF, { since: first.next_since })) as any;
    expect(all.pull_request.reviews.map((r: any) => r.submitted_at)).toEqual(["2026-01-07T00:00:00Z"]);
    // The one left over is read on the next call: nothing was skipped by the cursor.
    const next = (await g().read(REF, { since: rest.next_since })) as any;
    expect(next.pull_request.reviews).toEqual([]);
    expect(next.next_since).toBe(rest.next_since);
  });

  it("caps the cursor at the last review shown when a newer comment would otherwise step over it, so neither is skipped", async () => {
    // One small comment at 2026-01-08: it fits, and it is newer than the seventh review (2026-01-07, held back). A cursor put at
    // the comment would pass that review; capping it at the last review shown (2026-01-06) keeps it for the next read.
    const one = [comment(1, "2026-01-08T00:00:00Z", "small")];
    const reader = () => gh((path, url) => {
      if (path === "/repos/a/b/issues/5") return ok({ number: 5, state: "open", html_url: "u", title: "t", body: "b", comments: 1, labels: [], updated_at: "2026-01-10T00:00:00Z", pull_request: {} });
      if (path === "/repos/a/b/issues/5/comments") { const s = url.searchParams.get("since"); return ok(one.filter((c) => !s || c.updated_at >= s)); }
      if (path === "/repos/a/b/pulls/5") return ok({ head: { sha: "a".repeat(40) }, base: { ref: "main" }, draft: false, merged: false });
      if (path === "/repos/a/b/pulls/5/reviews") return ok(seven);
      if (path.endsWith("/status")) return ok({ statuses: [] });
      if (path.endsWith("/check-runs")) return ok({ check_runs: [] });
    });
    const out = (await reader().read(REF)) as any;
    expect(out.comments.map((c: any) => c.id)).toEqual([1]);
    expect(out.pull_request.reviews).toHaveLength(6);
    // The review side stops at the last review shown, not the newer comment that was delivered.
    expect(out.next_since).toBe("2026-01-08T00:00:00.000Z#1~2026-01-06T00:00:00.000Z~105");
    const rest = (await reader().read(REF, { since: out.next_since })) as any;
    expect(rest.pull_request.reviews.map((r: any) => r.submitted_at)).toEqual(["2026-01-07T00:00:00Z"]);
  });

  it("keeps a pending review with no submitted_at on an initial read, the way the first read shows the conversation", async () => {
    // A draft review the account has not submitted yet has no submitted_at: it is part of the initial read, not dropped by the
    // cursor filter. A later read with `since` has no time to place it at, so it is left to the initial read (as before).
    const pending = { id: 900, user: { login: "x" }, state: "PENDING", submitted_at: null, body: "draft" };
    const reader = () => gh((path) => {
      if (path === "/repos/a/b/issues/5") return ok({ ...prIssue, comments: 0 });
      if (path === "/repos/a/b/pulls/5") return ok({ head: { sha: "abc" }, base: { ref: "main" }, draft: false, merged: false });
      if (path === "/repos/a/b/pulls/5/reviews") return ok([pending]);
      if (path.endsWith("/status")) return ok({ statuses: [] });
      if (path.endsWith("/check-runs")) return ok({ check_runs: [] });
    });
    const first = (await reader().read(REF)) as any;
    expect(first.pull_request.reviews).toHaveLength(1);
    expect(first.pull_request.reviews[0].state).toBe("PENDING");
    // The pending review carries no time, so the cursor does not move to it.
    expect(first.next_since).toBe("2026-01-10T00:00:00.000Z#0~2026-01-10T00:00:00.000Z~0");
    const later = (await reader().read(REF, { since: first.next_since })) as any;
    expect(later.pull_request.reviews).toEqual([]);
  });

  it("keeps comment and review IDs in separate cursor positions, so a same-second comment with a lower ID is not skipped", async () => {
    // The review at 12:00:00 has ID 500 and the issue comment in the same second has ID 100: the IDs are from different collections,
    // so one tie-breaker comparing them would pass the comment. Each side keeps its own time and ID.
    const reviews = [review(500, "2026-01-05T12:00:00Z")];
    const sameSecond = [comment(100, "2026-01-05T12:00:00Z", "in the same second")];
    let commentVisible = false;
    const reader = () => gh((path, url) => {
      // Before the comment exists the item's own `updated_at` is earlier than the comment, as GitHub reports it.
      if (path === "/repos/a/b/issues/5") return ok({ ...prIssue, comments: commentVisible ? 1 : 0, updated_at: commentVisible ? "2026-01-05T12:00:00Z" : "2026-01-05T11:00:00Z" });
      if (path === "/repos/a/b/issues/5/comments") { const s = url.searchParams.get("since"); return ok(sameSecond.filter((c) => commentVisible && (!s || c.updated_at >= s))); }
      if (path === "/repos/a/b/pulls/5") return ok({ head: { sha: "abc" }, base: { ref: "main" }, draft: false, merged: false });
      if (path === "/repos/a/b/pulls/5/reviews") return ok(reviews);
      if (path.endsWith("/status")) return ok({ statuses: [] });
      if (path.endsWith("/check-runs")) return ok({ check_runs: [] });
    });
    const first = (await reader().read(REF)) as any;
    expect(first.pull_request.reviews).toHaveLength(1);
    commentVisible = true;
    // The comment's own side is at 11:00:00, not the review's time-and-ID, so the lower comment ID is still delivered.
    const second = (await reader().read(REF, { since: first.next_since })) as any;
    expect(second.comments.map((c: any) => c.id)).toEqual([100]);
    expect(first.next_since).toBe("2026-01-05T11:00:00.000Z#0~2026-01-05T12:00:00.000Z~500");
    expect(second.pull_request.reviews).toEqual([]);
    const third = (await reader().read(REF, { since: second.next_since })) as any;
    expect(third.comments).toEqual([]);
  });

  it("reads an older cursor (a bare time, or time#id) as before, and refuses one it cannot place", async () => {
    const reader = () => gh((path, url) => {
      if (path === "/repos/a/b/issues/5") return ok({ ...prIssue, comments: 0 });
      if (path === "/repos/a/b/issues/5/comments") return ok([]);
      if (path === "/repos/a/b/pulls/5") return ok({ head: { sha: "abc" }, base: { ref: "main" }, draft: false, merged: false });
      if (path === "/repos/a/b/pulls/5/reviews") return ok(seven);
      if (path.endsWith("/status")) return ok({ statuses: [] });
      if (path.endsWith("/check-runs")) return ok({ check_runs: [] });
    });
    // An old "#<id>" cursor filters both sides at that time and ID, as it did before the sides were split.
    const old = (await reader().read(REF, { since: "2026-01-03T00:00:00Z#102" })) as any;
    // Only after the cursor: with "#<n>", review 102 (at Jan 3) is not past it; a bare time at Jan 3+1s still includes review
    // 102 at Jan 3, and both leave the reply at six of the seven.
    const older = ["2026-01-04T00:00:00Z", "2026-01-05T00:00:00Z", "2026-01-06T00:00:00Z", "2026-01-07T00:00:00Z"];
    expect(old.pull_request.reviews.map((r: any) => r.submitted_at)).toEqual(older);
    const bare = (await reader().read(REF, { since: "2026-01-03T00:00:01Z" })) as any;
    expect(bare.pull_request.reviews.map((r: any) => r.submitted_at)).toEqual(older);
    // A side with an unreadable time is refused; a "-" side is just absent.
    await expect(reader().read(REF, { since: "2026-01-03T00:00:00Z~nope" })).rejects.toThrow(/since must be a time/);
    await expect(reader().read(REF, { since: "-" })).rejects.toThrow(/since must be a time/);
  });
});
