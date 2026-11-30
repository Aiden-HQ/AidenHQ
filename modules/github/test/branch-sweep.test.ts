// Ship's branch sweep (branch-sweep.ts): the rule (sweepable) and the compare-and-swap delete (sweep).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sweep, sweepable } from "../service/src/branch-sweep.ts";

const v = (over = {}) => ({ deleteOnMerge: true, defaultBranch: "main", branches: [], open: [], ...over });
const br = (name, tip, ...closed) => ({ name, tip, closed: closed.map(([number, head]) => ({ number, head, fork: false })) });

test("only a closed PR's own head, unused, off the default branch, on an opted-in repo is sweepable", () => {
  const base = v({
    branches: [br("feat/a", "a1", [1, "a1"]), br("feat/b", "b2", [2, "b1"]), br("main", "m1", [3, "m1"]), br("feat/base", "c1", [4, "c1"]), br("feat/open", "d1", [5, "d1"]),
      br("feat/two", "e2", [6, "e1"], [7, "e2"]), br("feat/none", "g1"), { name: "feat/fork", tip: "f1", closed: [{ number: 9, head: "f1", fork: true }] }],
    open: [{ head: "feat/child", base: "feat/base", fork: false }, { head: "feat/open", base: "main", fork: false }],
  });
  assert.deepEqual(sweepable(base).map((x) => x.branch).sort(), ["feat/a", "feat/two"], "moved tip, default, open head, open base, fork PR and no PR are kept");
  assert.deepEqual(sweepable({ ...base, deleteOnMerge: false }), [], "a repo that hasn't opted in keeps every branch");
  assert.equal(sweepable(v({ branches: [br("fix", "f1", [1, "f1"])], open: [{ head: "fix", base: "main", fork: true }] })).length, 1, "a fork's open PR of the same name doesn't keep ours");
});

const page = (r) => ({ data: { repository: { id: "R1", deleteBranchOnMerge: true, defaultBranchRef: { name: "main" }, refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, ...r } } });
const node = (name, tip, n = 1) => ({ name, target: { oid: tip }, associatedPullRequests: { nodes: [{ number: n, headRefOid: tip, isCrossRepository: false }] } });
const rig = (g, { inUse = [], mutate, stopped } = {}) => {
  const mutations = [], reads = [];
  const deadlines = [];
  return { mutations, reads, deadlines, run: () => sweep("acme/app", {
    stopped,
    graphql: async () => (typeof g === "function" ? g() : g),
    actor: {
      rest: async (m, path) => (reads.push(path), { status: 200, body: inUse.some((x) => path.includes(x)) ? [{ number: 9 }] : [] }),
      mutate: async (_n, vars, o) => (mutations.push(vars.input), deadlines.push(o?.deadline), mutate?.(vars.input) ?? { status: 200, body: { data: {} } }),
    } }) };
};

test("the sweep deletes by compare-and-swap, keeps a branch that moved or was just reopened, and a read error deletes nothing", async () => {
  const g = page({ refs: { pageInfo: { hasNextPage: false }, nodes: [node("feat/a", "a1"), node("feat/b", "b1", 2), node("feat/c", "c1", 3)] } });
  const r = rig(g, { inUse: ["head=acme%3Afeat%2Fc"], mutate: (i) => (i.refUpdates[0].name.endsWith("feat/b") ? { status: 200, body: { errors: [{ message: "Expected ref to point to b1" }] } } : undefined) });
  const out = await r.run();
  assert.deepEqual(out.deleted, ["feat/a"]);
  assert.deepEqual(out.kept.sort((x, y) => x.branch.localeCompare(y.branch)), [{ branch: "feat/b", why: "moved" }, { branch: "feat/c", why: "in use" }]);
  assert.deepEqual(r.mutations[0], { repositoryId: "R1", refUpdates: [{ name: "refs/heads/feat/a", beforeOid: "a1", afterOid: "0".repeat(40) }] });
  assert.ok(r.reads.some((p) => p.includes("base=feat%2Fa")), "the open PRs on the branch as a base are read again too");
  const bad = rig({ data: null, errors: [{ message: "boom" }] });
  await assert.rejects(bad.run(), /incomplete/);
  assert.equal(bad.mutations.length, 0);
  const off = rig(page({ deleteBranchOnMerge: false, refs: { pageInfo: {}, nodes: [node("feat/a", "a1")] } }));
  assert.deepEqual(await off.run(), { deleted: [], kept: [] });
  assert.equal(off.mutations.length, 0, "a repo that hasn't opted in: no write");
});

test("the delete carries the sweep's deadline, and nothing more is deleted once the asker hung up", async () => {
  const g = page({ refs: { pageInfo: { hasNextPage: false }, nodes: [node("feat/a", "a1"), node("feat/b", "b1", 2)] } });
  const r = rig(g);
  await r.run();
  assert.ok(r.deadlines.length === 2 && r.deadlines.every((d) => typeof d === "number"), "every delete is bound by the deadline");
  let gone = false;
  const s = rig(g, { stopped: () => gone });
  s.mutations.push = ((push) => (...a) => { gone = true; return push(...a); })(s.mutations.push.bind(s.mutations));
  const out = await s.run();
  assert.deepEqual(out.deleted, ["feat/a"]);
  assert.deepEqual(out.kept, [{ branch: "feat/b", why: "stopped: ship hung up" }]);
});
