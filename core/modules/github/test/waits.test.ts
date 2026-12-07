import { afterEach, expect, test } from "bun:test";
import type { Seen } from "../../../test/fakes/http-vendor.ts";
import { githubWorld, type GithubWorld } from "../../../test/github-world.ts";

// A task waits for a PR or issue to close (`github_wait`): an open one arms the wait, a closed one answers at once, and the
// feed's close ends the wait with a comment effect on that task, once, however often the event is delivered. Synthetic data.

let g: GithubWorld | undefined;
afterEach(async () => {
  await g?.close();
  g = undefined;
}, 30_000);

const path = (r: Seen) => r.path.split("?")[0] ?? "";
type Effect = { position: string; kind: string; task: string; body: string };
async function deliver(w: GithubWorld, events: { position: string; kind: string; body: unknown }[]): Promise<Effect[]> {
  const r = await w.h.host.workers.invoke("github", "subscriber:github.on_wait", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(`on_wait: ${r.why}`);
  return r.value as Effect[];
}
const closed = (position: string, kind: string, data: Record<string, unknown>, resource = "Acme/Api") => ({ position, kind, body: { resource, data } });

test("an open PR arms the wait, its merge comments on the waiting task once, and a closed one answers at once", async () => {
  g = await githubWorld();
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  let state = "open";
  w.vendor.state.answer = (r) => {
    if (path(r) === "/repos/acme/api/issues/7") return { status: 200, body: { state, pull_request: {} } };
    if (path(r) === "/repos/acme/api/pulls/7") return { status: 200, body: { merged: true } };
    return { status: 404, body: {} };
  };
  expect(await w.call("github_wait", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { armed: true } });
  const waits = (await w.h.db.owner.pool.query('select task, repo, number from "mod_github".task_waits')).rows;
  expect(waits).toHaveLength(1);
  const task = String(waits[0]?.task);

  // Another PR, a comment, or a non-close changes nothing.
  expect(await deliver(w, [closed("1", "pull_request.closed", { number: 8, merged: true }), closed("2", "pull_request.synchronize", { number: 7 })])).toEqual([]);
  const first = await deliver(w, [closed("3", "pull_request.closed", { number: 7, merged: true })]);
  expect(first).toEqual([{ position: "3", kind: "comment", task, body: "GitHub: Acme/Api#7 merged." }]);
  // A re-delivery returns what the first one owed, and the wait is gone.
  expect(await deliver(w, [closed("3", "pull_request.closed", { number: 7, merged: true })])).toEqual(first);
  expect(await deliver(w, [closed("4", "pull_request.closed", { number: 7, merged: true })])).toEqual([]);

  state = "closed";
  expect(await w.call("github_wait", { repo: "acme/api", number: 7 })).toMatchObject({ kind: "ok", result: { armed: false, now: "GitHub: acme/api#7 merged." } });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_waits')).rowCount).toBe(0);
}, 120_000);

test("an unmerged close and the code host's own close end a wait too", async () => {
  g = await githubWorld();
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/9" ? { status: 200, body: { state: "open" } } : { status: 404, body: {} });
  await w.call("github_wait", { repo: "acme/api", number: 9 });
  const [e] = await deliver(w, [closed("5", "codehost.pr_changed", { number: 9, change: "closed" })]);
  expect(e?.body).toBe("GitHub: Acme/Api#9 closed without merging.");
}, 120_000);

test("a repo the feed does not watch is refused, and a late close from before the wait does not end it", async () => {
  g = await githubWorld();
  const w = g;
  w.vendor.state.answer = (r) => (path(r) === "/repos/acme/api/issues/5" ? { status: 200, body: { state: "open" } } : { status: 404, body: {} });
  expect(await w.call("github_wait", { repo: "acme/api", number: 5 })).toMatchObject({ kind: "failed", error: expect.stringContaining("does not watch") });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_waits')).rowCount).toBe(0);
  await w.setting("github_repos", ["acme/api"]);
  await w.call("github_wait", { repo: "acme/api", number: 5 });
  expect(await deliver(w, [closed("6", "issues.closed", { number: 5, closed_at: "2020-01-01T00:00:00Z", state_reason: "completed" }, "acme/api")])).toEqual([]);
  const [e] = await deliver(w, [closed("7", "issues.closed", { number: 5, closed_at: "2999-01-01T00:00:00Z", state_reason: "not_planned" }, "acme/api")]);
  expect(e?.body).toBe("GitHub: acme/api#5 closed (not_planned).");
}, 120_000);

test("a commit not yet on the default branch arms the wait; the branch move that brings it ends it once, and one already there answers at once", async () => {
  g = await githubWorld();
  const w = g;
  await w.setting("github_repos", ["acme/api"]);
  const SHA = "abc1234def5678abc1234def5678abc1234def56";
  let onMain = false;
  w.vendor.state.answer = (r) => {
    const p = path(r);
    if (p === "/repos/acme/api") return { status: 200, body: { default_branch: "main" } };
    if (p === "/repos/acme/api/compare/abc1234...main" || p === "/repos/acme/api/compare/fff0000...main") return { status: 200, body: { status: onMain && p.includes("abc1234") ? "ahead" : "diverged" } };
    return { status: 404, body: {} };
  };
  expect(await w.call("github_wait", { repo: "acme/api", sha: "ABC1234" })).toMatchObject({ kind: "ok", result: { armed: true } });
  expect(await w.call("github_wait", { repo: "acme/api", sha: "fff0000" })).toMatchObject({ kind: "ok", result: { armed: true } });
  const taskOf = async (sha: string) => String((await w.h.db.owner.pool.query('select task from "mod_github".task_sha_waits where sha = $1', [sha])).rows[0]?.task);
  const task = await taskOf("abc1234");
  const other = await taskOf("fff0000");

  const push = (position: string, after: string, commits: string[], o: { resource?: string; at?: string } = {}) => ({ position, kind: "push", ...(o.at ? { at: o.at } : {}), body: { resource: o.resource ?? "acme/api", data: { ref: "refs/heads/main", before: "t0", after, commits } } });
  // A move that does not bring it, another repo's move, and one logged before the wait was armed change nothing.
  expect(await deliver(w, [push("10", "0000000aaaa", ["0000000aaaa"]), push("11", SHA, [SHA], { resource: "acme/other" }), push("12", SHA, [SHA], { at: "2020-01-01T00:00:00Z" })])).toEqual([]);
  // It lands in the middle of a move: the move's commits carry it.
  const first = await deliver(w, [push("13", "9999999eeee", [SHA, "9999999eeee"])]);
  expect(first).toEqual([{ position: "13", kind: "comment", task, body: "GitHub: abc1234 is on acme/api's default branch." }]);
  expect(await deliver(w, [push("13", "9999999eeee", [SHA, "9999999eeee"])])).toEqual(first);
  expect(await deliver(w, [push("14", SHA, [SHA])])).toEqual([]);
  // The new tip itself lands its commit too.
  expect(await deliver(w, [push("15", "FFF0000999", [], { resource: "Acme/Api" })])).toEqual([{ position: "15", kind: "comment", task: other, body: "GitHub: fff0000 is on Acme/Api's default branch." }]);

  onMain = true;
  expect(await w.call("github_wait", { repo: "acme/api", sha: "abc1234" })).toMatchObject({ kind: "ok", result: { armed: false, now: "GitHub: abc1234 is on acme/api's default branch." } });
  expect((await w.h.db.owner.pool.query('select 1 from "mod_github".task_sha_waits')).rowCount).toBe(0);
}, 120_000);
