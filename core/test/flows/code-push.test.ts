import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { publishParts, type CodeHost } from "../../src/sandbox/index.ts";
import { boxRig, closeLive, engineer, executor, git, live, pushed, run, runCleanup, said, tip, type Box } from "./code-push-kit.ts";

// The code connection's writes through the write record, on real Postgres and real git, the remotes local bare repos (the
// local arm needs no token). A publish is an Engineer's run's `code.publish`: its computer uploaded the branch (a bundle the
// kernel stages per run and branch) and its box calls the tool while its attempt waits on it. A proposal is an agent's call.

afterEach(async () => {
  await closeLive();
  await runCleanup();
});


test("publish lands the uploaded head once", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const head = await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/topic`)).toBe(head);
  expect(await pushed(r.x)).toHaveLength(1);
  // What status proves: the remote branch at the head, and nothing else.
  const exec = executor(r);
  const [row] = await r.x.q("select effect_key from core.writes where connection = 'code'");
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A push proved only after a restart still gets its event, once.
  // Never recorded at all: neither the log row nor its receipt.
  await r.x.db.owner.pool.query("with gone as (delete from events.log where kind = 'code.pushed' returning workspace_id, source, source_id) delete from events.keys k using gone g where k.workspace_id = g.workspace_id and k.source = g.source and k.source_id = g.source_id");
  await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  expect(await pushed(r.x)).toHaveLength(1);
  // A stored request changed after it was authorized is never sent.
  const [wr] = await r.x.q("select id, tool, args from core.writes where connection = 'code'");
  await r.x.db.owner.pool.query("update core.writes set args = jsonb_set(args, '{branch}', '\"agent/x/other\"') where id = $1", [wr.id]);
  expect(await exec.execute({ ws: r.x.ws, writeId: wr.id, connection: "code", tool: wr.tool, args: wr.args, effectKey: "k2" })).toMatchObject({ outcome: "failed", error: expect.stringContaining("no longer matches") });
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
  await git(r.remotes, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/agent/${p.number}/topic`, r.base);
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
}, 60_000);

test("a lost answer with the tip at remoteBefore is unknown", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  // The branch already exists at the base: that is the push's remoteBefore.
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `${r.base}:refs/heads/${branch}`);
  const head = await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, branch)).toBe(head);
  const [row] = await r.x.q("select effect_key from core.writes where connection = 'code'");
  // The tip back at remoteBefore proves nothing either way (the push may land late, or the branch was reset): unknown, never failed.
  await git(r.remotes, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/${branch}`, r.base);
  expect(await executor(r).status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toBe("unknown");
}, 60_000);

test("the release kernel's computers wiring publishes an uploaded head to the code host", async () => {
  const r = await boxRig({ kernelWiring: true });
  const p = await engineer(r);
  const head = await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  // Not `not_wired`: the code host and the publish facts came from the kernel's environment.
  expect(said(p.got.get("p1"))).toBe("ok");
  expect(await tip(r, `agent/${p.number}/topic`)).toBe(head);
  // And the instance repo named in the environment is outside the scope, so it is never pushed to (the publish rule `instance-repo` is tested below).
  await p.upload({ repo: "local/instance", branch: `agent/${p.number}/x` });
  await p.push({ name: "p2", repo: "local/instance", branch: `agent/${p.number}/x` });
  expect(said(p.got.get("p2"))).toBe("repo_out_of_scope");
}, 60_000);

test("publish rules refuse what legacy refuses", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  await p.upload({ repo: "local/instance", branch: `agent/${p.number}/x` });
  await p.upload({ branch: "agent/9999/topic" });
  await p.upload({ branch: "main" });
  await p.push({ name: "a", repo: "local/instance", branch: `agent/${p.number}/x` }, { name: "b", branch: "agent/9999/topic" }, { name: "c", branch: "main" });
  // A task marked untrusted publishes nothing.
  await p.upload({ branch: `agent/${p.number}/z` });
  await r.x.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [r.x.ws, p.task]);
  await p.push({ name: "e", branch: `agent/${p.number}/z` });
  expect(["a", "b", "c", "e"].map((n) => said(p.got.get(n)))).toEqual(["instance-repo", "branch-namespace", "outside-default-branch", "untrusted_session"]);
  expect(await tip(r, "agent/9999/topic")).toBeNull();
  expect(await tip(r, "main")).toBe(r.base);
  expect(await pushed(r.x)).toHaveLength(0);
  // The ported table cases (legacy plan.test.ts), the push rows.
  const s = { agentsOrgs: ["acme-agents", "local"], productRepo: "acme/aidenhq", instanceRepo: "local/aidenhq-instance", requester: { platform: false }, namespace: "7" };
  const b = (branch: string, extra: object = {}, repo = s.productRepo) => ({ repo, branch, defaultBranch: "main", files: ["src/a.ts"], ...extra });
  const rules = (x: ReturnType<typeof b>, st = s) => publishParts(x, st).map((q) => [q.tier, q.rule]);
  expect(rules(b("fix/x"))).toEqual([[2, "branch-namespace"]]);
  expect(rules(b("agent/8/fix"))).toEqual([[2, "branch-namespace"]]);
  expect(rules(b("agent/7/fix", {}, "other/lib"))).toEqual([[0, "outside-push"]]);
  expect(rules(b("fix/x"), { ...s, requester: { platform: true } })).toEqual([[0, "product-push-branch"]]);
  expect(rules(b("agent/8/fix", { handoff: true }))).toEqual([[0, "handoff-push"]]);
  expect(rules(b("agent/8/fix", { adopted: true }))).toEqual([[0, "adopted-push"]]);
  expect(rules(b("main", { adopted: true }))).toEqual([[2, "product-default-branch"]]);
  expect(rules(b("ship-pr-1891"))).toEqual([[2, "ship-scratch-branch"]]);
  const head = "a".repeat(40);
  const ship = { number: 9, generation: 1, expected: head, head, branch: "ship-pr-9", headRef: "ship-pr-9", current: 1 };
  expect(rules(b("ship-pr-9", { ship }))).toEqual([[0, "product-push-branch"]]);
  expect(rules(b("ship-pr-9", { ship: { ...ship, current: null } }))).toEqual([[2, "ship-generation"]]);
  // A fix filed on the PR pushes; any hold Ship states (fork hand-off, stopped, paused) refuses: one decision, no exceptions.
  const filed = { ...ship, task: "t1", filedOn: ["t1"] };
  expect(rules(b("ship-pr-9", { ship: filed }))).toEqual([[0, "product-push-branch"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, hold: { kind: "fork", reason: "it needs a new hand-off" } } }))).toEqual([[2, "ship-generation"]]);
  expect(rules(b("ship-pr-9", { ship: { ...ship, hold: { kind: "stopped" } } }))).toEqual([[2, "ship-generation"]]);
  expect(rules(b("ship-pr-9", { ship: { ...ship, hold: { kind: "paused" } } }))).toEqual([[2, "ship-generation"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, head: "b".repeat(40) } }))).toEqual([[2, "ship-head-moved"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, headRepo: null } }))).toEqual([[2, "ship-fork"]]);
  expect(rules(b("ship-pr-9", { ship: { ...filed, task: "t1", filedOn: [] } }))).toEqual([[2, "ship-scope"]]);
  expect(rules(b("main", {}, "acme-agents/app"))).toEqual([[1, "default-branch"]]);
  expect(rules(b("feat", { files: ["src/a.ts", ".github/workflows/ci.yml"] }, "acme-agents/app"))).toEqual([[0, "agents-org-branch"], [1, "github-dir"]]);
}, 60_000);

test("an open PR inside the namespace needs a verified owner", async () => {
  const pulls = (local: CodeHost): CodeHost => ({ ...local, openPulls: async () => [{ number: 5, repo: "local/demo" }] });
  const r = await boxRig({ codeHost: pulls });
  const p = await engineer(r);
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("ship-generation");
  expect(p.got.get("p1")?.text).toContain("isn't installed");
  await r.x.close();
  live.l = undefined;

  const bound = await boxRig({ codeHost: pulls, facts: { facts: async () => ({ adopted: true }) } });
  const q = await engineer(bound);
  const head = await q.upload({ branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", branch: `agent/${q.number}/topic` });
  expect(said(q.got.get("p1"))).toBe("ok");
  expect(await tip(bound, `agent/${q.number}/topic`)).toBe(head);
}, 60_000);

test("a filed fix pushes while Ship states no hold; fork, stopped and paused holds refuse", async () => {
  let hold: { kind: string; reason?: string } | undefined;
  let task = "";
  let expected = "";
  const r = await boxRig({
    facts: {
      facts: async (_repo, branch) => ({ ship: { number: 9, generation: 1, expected, head: expected, headRef: branch, branch, current: 1, task, filedOn: [task], ...(hold ? { hold } : {}) } }),
    },
  });
  const p = await engineer(r);
  task = p.task;
  expected = r.base;
  const land = async (name: string) => {
    const branch = `agent/${p.number}/${name}`;
    const head = await p.upload({ branch });
    await p.push({ name, branch });
    return { branch, head };
  };
  const landed = await land("fix");
  expect(said(p.got.get("fix"))).toBe("ok");
  expect(await tip(r, landed.branch)).toBe(landed.head);
  for (const [name, next] of [
    ["fork", { kind: "fork", reason: "a fork's PR needs a new hand-off" }],
    ["stopped", { kind: "stopped" }],
    ["paused", { kind: "paused" }],
  ] as const) {
    hold = next;
    const refused = await land(name);
    expect(said(p.got.get(name))).toBe("ship-generation");
    expect(await tip(r, refused.branch)).toBeNull();
  }
}, 60_000);

test("a changed fact before sending pushes nothing", async () => {
  // The ship generation moves between prepare and execute.
  let n = 0;
  const head = "b".repeat(40);
  const r = await boxRig({ facts: { facts: async () => (++n === 1 ? { adopted: true } : { ship: { number: 3, generation: 1, expected: head, head, branch: "x", headRef: "x", current: 2 } }) } });
  const p = await engineer(r);
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
  await r.x.close();
  live.l = undefined;

  // The remote tip moves between prepare and execute.
  let m = 0;
  let rig: Box | undefined;
  const moved = await boxRig({
    facts: {
      facts: async () => {
        if (++m === 2 && rig) await git(rig.remotes, "--git-dir", join(rig.remotes, "demo.git"), "update-ref", `refs/heads/agent/${q.number}/topic`, rig.base);
        return {};
      },
    },
  });
  rig = moved;
  const q = await engineer(moved);
  await q.upload({ branch: `agent/${q.number}/topic` });
  await q.push({ name: "p1", branch: `agent/${q.number}/topic` });
  // The tip moved after the last check: the lease refuses it at the remote.
  expect(said(q.got.get("p1"))).toBe("failed");
  expect(q.got.get("p1")?.text).toMatch(new RegExp(`refs/heads/agent/${q.number}/topic.*\\[reject`));
  expect(await tip(moved, `agent/${q.number}/topic`)).toBe(moved.base);
}, 60_000);

test("a signed-commits refusal says the repository requires signed commits", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const hook = join(r.remotes, "demo.git", "hooks", "pre-receive");
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do echo "remote: error: GH013: Repository rule violations found. Commits must have verified signatures." >&2; exit 1; done\n', { mode: 0o755 });
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toMatch(/GH013: Repository rule violations found.*the repository requires signed commits/s);
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
}, 60_000);

test("a ruleset refusal keeps the specific violation in the error", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const hook = join(r.remotes, "demo.git", "hooks", "pre-receive");
  writeFileSync(hook, [
    "#!/bin/sh",
    "while read old new ref; do",
    '  echo "error: GH013: Repository rule violations found for refs/heads/agent/topic" >&2',
    '  echo "" >&2',
    '  echo "- GITHUB PUSH PROTECTION" >&2',
    '  echo "  Resolve the following violations before pushing again" >&2',
    '  echo "" >&2',
    '  echo "    - Push cannot contain secrets" >&2',
    '  echo "      - commit: abcdef" >&2',
    '  echo "        path: core/config.ts:7" >&2',
    "  exit 1",
    "done",
    "",
  ].join("\n"), { mode: 0o755 });
  await p.upload({ branch: `agent/${p.number}/topic` });
  await p.push({ name: "p1", branch: `agent/${p.number}/topic` });
  expect(said(p.got.get("p1"))).toBe("failed");
  expect(p.got.get("p1")?.text).toMatch(/GH013: Repository rule violations found.*Push cannot contain secrets/s);
  expect(await tip(r, `agent/${p.number}/topic`)).toBeNull();
}, 60_000);

test("no force: a branch moved by someone else is not overwritten", async () => {
  const r = await boxRig();
  const p = await engineer(r);
  const branch = `agent/${p.number}/topic`;
  // Someone else's commit is already on the remote branch; the upload started from the base, so its push is not a fast-forward.
  await git(r.work, "checkout", "-q", "-B", "theirs", r.base);
  await Bun.write(join(r.work, "THEIRS"), "x\n");
  await git(r.work, "add", "-A");
  await git(r.work, "commit", "-q", "-m", "theirs");
  await git(r.work, "push", "-q", join(r.remotes, "demo.git"), `theirs:refs/heads/${branch}`);
  const theirs = await tip(r, branch);
  await p.upload({ branch });
  await p.push({ name: "p1", branch });
  expect(said(p.got.get("p1"))).toBe("branch_moved");
  expect(await tip(r, branch)).toBe(theirs);
}, 60_000);

test("tier 1 pushes go to the reviewer", async () => {
  const r = await boxRig({ review: "reject" });
  const p = await engineer(r);
  const branch = `agent/${p.number}/ci`;
  await p.upload({ branch, files: { ".github/workflows/ci.yml": "on: push\n" } });
  await p.upload({ branch: `agent/${p.number}/plain` });
  await p.push({ name: "a", branch }, { name: "b", tool: "publish_reviewed", branch: `agent/${p.number}/plain` }, { name: "c", tool: "publish_reviewed", branch });
  expect(said(p.got.get("a"))).toBe("needs_review");
  expect(said(p.got.get("b"))).toBe("no_review_needed");
  expect(r.reviews).toEqual(["publish_reviewed"]);
  expect(said(p.got.get("c"))).not.toBe("ok");
  expect(await tip(r, branch)).toBeNull();
}, 60_000);
