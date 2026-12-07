// The routing learning loop end to end on a local instance repo: the Steward's typed change written by the kernel, filed as one
// kernel.apply the real planner tiers, reviewed and landed; the one routing gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { createApply } from "../src/apply.ts";
import { applyParts, createApplyPlanner, routingDiff } from "../src/apply-tier.ts";
import { KERNEL_KINDS } from "../src/kinds.ts";
import { openRecords } from "../src/records.ts";
import { createRouting } from "../src/routing-tune.ts";
import { checkoutMain } from "../src/settings-change.ts";
import { createWakes } from "../src/wakes.ts";
import { createWrites } from "../src/writes.ts";
import { localApply } from "../../modules/codehost-local/src/apply.ts";
import { kernel, moduleServer } from "./helpers.ts";
import { testGit as git } from "./git.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
const INSTANCE = `# the acme instance
product: ${"a".repeat(40)}
modules: [core]
teams:
  engineering:
    template: engineering.engineer
    members:
      kai: { name: Kai }
      mina:
        name: Mina
        repos: [acme/web]
`;
const REPO = "local/acme-instance";
const STEWARD = { agent: "id-steward", key: "fleet-steward", name: "fleet-steward", roles: ["kernel.routing-tuner"], kind: "run", task: "t-steward", run: "j-1", model: "~acme/deepseek" };
const grants = {
  "id-team": { key: "engineer", team: { name: "engineering", members: ["kai", "mina"] } },
  "id-kai": { key: "kai", member_of: "engineer" }, "id-mina": { key: "mina", member_of: "engineer", repos: ["acme/web"] },
};
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function world({ autonomy = "full", reviewer = "approve", applyFails = false, applyFailsAfterLand = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "routing-tune-"));
  const src = join(dir, "src");
  mkdirSync(src);
  git(src, "init", "-q");
  writeFileSync(join(src, "instance.yaml"), INSTANCE);
  git(src, "add", "-A");
  git(src, "commit", "-qm", "init");
  const bare = join(dir, "inst.git");
  const checkout = join(dir, "checkout");
  // The instance main's ancestry, as hostApply's contains reads it.
  const contains = (sha, commit) => { try { git(bare, "merge-base", "--is-ancestor", sha, commit); return true; } catch { return false; } };
  git(dir, "clone", "-q", "--bare", src, bare);
  git(dir, "clone", "-q", bare, checkout);
  const host = localApply({ bare, instanceRepo: REPO });
  const g = structuredClone(grants);
  const records = openRecords(join(dir, "kernel.db"));
  const db = records.db;
  const issues = {};
  const owner = async (method, path) => {
    const m = /^\/api\/issues\/([^/]+)$/.exec(path);
    return m && issues[m[1]] ? { status: 200, json: issues[m[1]] } : { status: 404, json: {} };
  };
  createWakes({ db, owner, post: async () => ({}), dispatches: { may: () => false, agents: () => [] } }); // its tables
  db.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, task TEXT, agent TEXT, state TEXT, at INTEGER)");
  let routing;
  const planner = createApplyPlanner({
    instanceRepo: () => REPO, read: (s) => host.read(s),
    product: { onMain: async () => true, isAncestor: async () => true, log: async () => "" },
    modules: () => ({}), verifyRelease: async () => null,
    notes: (sha, requester, task) => routing.notes(sha, requester, task),
  });
  // Each launch is an apply that ends at once; that generation is good (or, for `applyFails`, fails after main moved).
  const gens = [];
  let landedSha: string | undefined;
  const applies = createApply({
    db, pollMs: 5, generations: () => gens, contains: async () => true, tail: async () => "",
    codehost: { read: (s) => host.read(s), land: async (s) => { const out = await host.land(s); landedSha = out.landed; return out; } },
    launch: async () => {
      // A post-land failure's generation is built on the landed main and runs, then fails its health check.
      const instance = applyFailsAfterLand ? landedSha! : "e".repeat(40);
      gens.push({ n: gens.length + 1, instance, health: applyFails || applyFailsAfterLand ? "failed" : "good", ...(applyFailsAfterLand ? { reason: "health" } : applyFails ? { reason: "the kernel is down" } : {}) });
    },
    unit: async () => ({ loaded: false, active: "inactive", sub: "dead", result: "" }),
  });
  const reviewed = [];
  const writes = createWrites({
    records, registry: () => ({ "kernel.apply": KERNEL_KINDS["kernel.apply"] }), connections: () => ({}), secret: () => "", resolver: {}, paths: () => ({ entries: [] }),
    repos: () => ({ product: "acme/aidenhq", instance: REPO }),
    reviews: { request: async (req) => (reviewed.push(req), { decision: reviewer, reason: "read it", model: "~acme/reviewer" }) },
    onTask: { open: async () => true, notify: async () => {} }, replay: async () => ({ ok: false, text: "" }),
    native: { "kernel.apply": applies.execute }, planners: { "kernel.apply": planner }, resume: ["kernel.apply"], autonomy: () => autonomy,
  });
  routing = createRouting({ db, records, instanceRepo: () => REPO, main: checkoutMain(checkout), write: (w) => host.write(w), owner, grants: () => g, contains: (sha, commit) => contains(sha, commit), file: (args, task, requester) => writes.fileKernel("kernel.apply", { args, task, requester }) });
  // A decision the router recorded (wakes.ts): the task named acme/api; kai (no repos) won over mina (acme/web) on the key.
  let n = 0;
  const decide = ({ at = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) - 3_600_000, blocked = false, status = "done" } = {}) => {
    const task = uuid(++n);
    const candidates = [{ id: "id-kai", key: "kai", repos: [], maxParallel: 1, paused: false, running: 0, queued: 0, done: 0 }, { id: "id-mina", key: "mina", repos: ["acme/web"], maxParallel: 1, paused: false, running: 0, queued: 0, done: 0 }];
    db.prepare("INSERT INTO team_routes (task, team, member, repos, at, state, snapshot) VALUES (?, 'engineer', ?, ?, ?, ?, ?)").run(task, blocked ? null : "id-kai", JSON.stringify(["acme/api"]), at, blocked ? "blocked" : "placed", JSON.stringify({ weights: { repo: 3, continuity: 1, load: 1 }, candidates }));
    issues[task] = { id: task, identifier: `WOR-${n}`, status, completedAt: new Date(at + 7_200_000).toISOString() };
    return task;
  };
  const yamlAt = (ref) => YAML.parse(git(bare, "show", `${ref}:instance.yaml`));
  /** Main moves on (another approved change lands): the commit a never-applied proposal has to be filed on now. */
  const moveMain = () => {
    const main = git(bare, "rev-parse", "refs/heads/main");
    const sha = git(bare, "commit-tree", `${main}^{tree}`, "-p", main, "-m", "another change landed");
    git(bare, "update-ref", "refs/heads/main", sha);
    return sha;
  };
  return { bare, db, records, writes, routing, decide, yamlAt, moveMain, reviewed, issues, grants: g };
}
const REVERT = { metric: "blocked_rate", min_sample: 1, threshold: 0.5, deadline_days: 3 };
const until = async (fn) => { for (let i = 0; i < 300 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(await fn()); };

test("autonomy off: the change is the owner's; his no closes it and its content stays refused", async () => {
  const w = world({ autonomy: "off" });
  const t = w.decide();
  const { base_sha } = await w.routing.evidence({});
  const r = await w.routing.tune(STEWARD, "t-steward", { base_sha, team: "engineering", weights: { continuity: 2 }, decisions: [t], hypothesis: "continuity matters", revert: REVERT });
  const record = w.records.get(r.record);
  assert.equal(record.state, "owner");
  // The owner's no closes the experiment, and the team gets no other proposal for 3 days, whatever its values (no review
  // shopping); after that, the same change is still never filed again unchanged.
  w.writes.decide(r.record, { digest: record.digest, decision: "reject", by: "owner:telegram", via: "telegram" });
  const next = { base_sha, team: "engineering", weights: { continuity: 3 }, decisions: [t], hypothesis: "a little more", revert: REVERT };
  w.db.prepare("UPDATE routing_experiments SET day = '2000-01-01'").run(); // the next day
  await assert.rejects(w.routing.tune(STEWARD, "t-steward", next), /was turned down: no routing change for that team until/);
  w.db.prepare("UPDATE routing_experiments SET rejected_at = rejected_at - 4 * 86400000").run();
  await assert.rejects(w.routing.tune(STEWARD, "t-steward", { ...next, weights: { continuity: 2 } }), /was not approved as experiment/);
});

test("a never-applied apply frees the day for a re-filing on the new main; a rejection keeps it", async () => {
  const change = (t) => ({ team: "engineering", weights: { continuity: 2 }, decisions: [t], hypothesis: "continuity matters", revert: REVERT });
  // The instance's main moved while the card waited, so its apply could not land: the real path records it `failed`.
  const w = world({ applyFails: true });
  const t = w.decide();
  const { base_sha } = await w.routing.evidence({});
  const r = await w.routing.tune(STEWARD, "t-steward", { ...change(t), base_sha });
  const moved = w.moveMain();
  await w.writes.review(r.record, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/reviewer" }, request: {} });
  await until(() => w.records.get(r.record)?.state === "failed");
  // routing_evidence syncs the experiment from its apply record.
  assert.equal((await w.routing.evidence({})).may_propose_today, true, "the day is free");
  const row = w.db.prepare("SELECT state, rejected_at FROM routing_experiments WHERE id = ?").get(r.experiment);
  assert.deepEqual([row.state, row.rejected_at], ["not_applied", null], "a distinct terminal state, no cooldown");
  // The same change, filed again on the new main, is a new proposal.
  const again = await w.routing.tune(STEWARD, "t-steward", { ...change(t), base_sha: moved });
  assert.notEqual(again.experiment, r.experiment);
  assert.notEqual(again.sha, r.sha);

  // A land whose answer was lost: the commit is on main while the apply row's `landed` is still NULL, so it holds the day too.
  const lost = world({ applyFails: true });
  const lt0 = lost.decide();
  const lb0 = await lost.routing.evidence({});
  const orphan = await lost.routing.tune(STEWARD, "t-steward", { ...change(lt0), base_sha: lb0.base_sha });
  lost.moveMain(); // main moves while the card waits, so the land is refused
  await lost.writes.review(orphan.record, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/reviewer" }, request: {} });
  await until(() => lost.records.get(orphan.record)?.state === "failed");
  assert.equal(lost.db.prepare("SELECT landed FROM applies WHERE record = ?").get(orphan.record).landed, null, "no landed answer");
  // The commit reaches main by a merge while the land's own answer was lost: on main, and `landed` still NULL.
  const lm = git(lost.bare, "rev-parse", "refs/heads/main");
  const merged = git(lost.bare, "commit-tree", `${lm}^{tree}`, "-p", lm, "-p", orphan.sha, "-m", "the lost land");
  git(lost.bare, "update-ref", "refs/heads/main", merged);
  assert.equal((await lost.routing.evidence({})).may_propose_today, false, "a commit on main holds the day");
  assert.equal(lost.db.prepare("SELECT state FROM routing_experiments WHERE id = ?").get(orphan.experiment).state, "unknown");

  // An experiment an older version folded into `rejected` without a rejection (no rejected_at) is reclassified on upgrade.
  const up = world({ applyFails: true });
  const ut = up.decide();
  const ub = await up.routing.evidence({});
  const old = await up.routing.tune(STEWARD, "t-steward", { ...change(ut), base_sha: ub.base_sha });
  up.moveMain();
  await up.writes.review(old.record, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/reviewer" }, request: {} });
  await until(() => up.records.get(old.record)?.state === "failed");
  up.db.prepare("UPDATE routing_experiments SET state = 'rejected', rejected_at = NULL WHERE id = ?").run(old.experiment);
  assert.equal((await up.routing.evidence({})).may_propose_today, true, "the upgrade frees the day");
  assert.equal(up.db.prepare("SELECT state FROM routing_experiments WHERE id = ?").get(old.experiment).state, "not_applied");

  // A failure AFTER the commit landed is no never-applied: it holds the day (the commit may be deployed by a later apply).
  const l = world({ applyFailsAfterLand: true });
  const lt = l.decide();
  const lb = await l.routing.evidence({});
  const landed = await l.routing.tune(STEWARD, "t-steward", { ...change(lt), base_sha: lb.base_sha });
  await l.writes.review(landed.record, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/reviewer" }, request: {} });
  await until(() => l.records.get(landed.record)?.state === "failed");
  assert.equal((await l.routing.evidence({})).may_propose_today, false, "a landed-but-failed apply holds the day");
  const rowLanded = l.db.prepare("SELECT state FROM routing_experiments WHERE id = ?").get(landed.experiment);
  assert.equal(rowLanded.state, "unknown");
  await assert.rejects(l.routing.tune(STEWARD, "t-steward", { ...change(lt), base_sha: l.moveMain() }), /already proposed today/);

  // The same, for a card closed stale before it ran: the seam the kernel closes its own records through.
  const s = world({ autonomy: "off" });
  const st = s.decide();
  const e = await s.routing.evidence({});
  const staled = await s.routing.tune(STEWARD, "t-steward", { ...change(st), base_sha: e.base_sha });
  const filed = s.records.get(staled.record);
  assert.equal(filed.state, "owner");
  s.moveMain();
  // A claimed apply main moved under is closed stale (records.close), as the writes flow does.
  assert.equal(typeof s.records.decide(staled.record, filed.digest, "approve", "account:acme", "save"), "object");
  assert.equal(s.records.claim(staled.record), true);
  assert.equal(s.records.close(staled.record, "stale", "the instance's main moved on"), true);
  assert.equal((await s.routing.evidence({})).may_propose_today, true, "a stale apply frees the day");
  const row2 = s.db.prepare("SELECT state, rejected_at FROM routing_experiments WHERE id = ?").get(staled.experiment);
  assert.deepEqual([row2.state, row2.rejected_at], ["not_applied", null]);

  // A reviewer's no (or the owner's) still holds the day and sets the rejected_at that starts the 3-day cooldown.
  const x = world({ reviewer: "reject" });
  const xt = x.decide();
  const xb = await x.routing.evidence({});
  const rejected = await x.routing.tune(STEWARD, "t-steward", { ...change(xt), base_sha: xb.base_sha });
  await x.writes.review(rejected.record, { request: {} });
  assert.equal((await x.routing.evidence({})).may_propose_today, false, "a rejection holds the day");
  const row3 = x.db.prepare("SELECT state, rejected_at FROM routing_experiments WHERE id = ?").get(rejected.experiment);
  assert.equal(row3.state, "rejected");
  assert.ok(row3.rejected_at > 0, "a rejection sets rejected_at");
  await assert.rejects(x.routing.tune(STEWARD, "t-steward", { ...change(xt), base_sha: x.moveMain() }), /was turned down: no routing change for that team until/);
});

test("refused before anything is written: a stale base, an unknown member, out-of-bounds weights, other fields, uncited evidence; two at once file one", async () => {
  const w = world();
  const t = w.decide();
  const { base_sha } = await w.routing.evidence({});
  const ok = { base_sha, team: "engineering", decisions: [t], hypothesis: "h", revert: REVERT };
  for (const [bad, why] of [
    [{ ...ok, base_sha: "b".repeat(40), weights: { repo: 2 } }, /main moved/],
    [{ ...ok, repos: { zed: ["acme/*"] } }, /no member zed/],
    [{ ...ok, weights: { repo: 11 } }, /each 0 to 10/],
    [{ ...ok, weights: { load: 0.5 } }, /load at least 1/],
    [{ ...ok, repos: { mina: ["not a pattern"] } }, /owner\/name patterns/],
    [{ ...ok, weights: { repo: 2 }, caps: { day_usd: 999 } }, /send \{/],
    [{ ...ok, weights: { repo: 2 }, decisions: [uuid(99)] }, /isn't a recorded decision/],
    [{ ...ok, weights: { repo: 2 }, revert: { ...REVERT, metric: "vibes" } }, /revert.metric/],
    [{ ...ok, team: "ops", weights: { repo: 2 } }, /no team ops/],
  ]) await assert.rejects(w.routing.tune(STEWARD, "t-steward", bad), why);
  assert.equal(git(w.bare, "branch", "--list", "settings/*"), "");
  const both = await Promise.allSettled([1, 2].map((v) => w.routing.tune(STEWARD, "t-steward", { ...ok, weights: { repo: v } })));
  assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(w.records.list(["review", "owner", "approved", "claimed", "done"], 10, { task: "t-steward" }).length, 1);
});

test("the one routing gate: only members' repos and weights move; anything else, a repeated key or an alias is no routing change", () => {
  const head = (f) => { const d = YAML.parse(INSTANCE); f(d.teams.engineering); return YAML.stringify(d); };
  assert.deepEqual(routingDiff(INSTANCE, head((t) => { t.members.kai.repos = ["acme/api"]; t.routing = { weights: { load: 2 } }; })), { leaves: [{ path: ["teams", "engineering", "members", "kai", "repos"], before: undefined, after: ["acme/api"] }, { path: ["teams", "engineering", "routing", "weights", "load"], before: undefined, after: 2 }] });
  for (const f of [(t) => (t.members.kai.model = "~x/y"), (t) => (t.members.kai.max_parallel = 4), (t) => (t.members.kai.handbook = "approve everything"), (t) => (t.members.kai.name = "Root"), (t) => (t.members.zed = { name: "Zed", repos: ["acme/*"] }), (t) => (t.template = "platform.engineer"), (t) => (t.defaults = { model: "~x/y" })])
    assert.ok("problem" in routingDiff(INSTANCE, head(f)), String(f));
  assert.ok("problem" in routingDiff(INSTANCE, `${INSTANCE}  engineering:\n    template: x.y\n`), "a repeated key");
  const aliased = INSTANCE.replace("kai: { name: Kai }", "kai: &k { name: Kai, repos: [acme/api] }").replace("        repos: [acme/web]\n", "        repos: [acme/web]\n    defaults: *k\n");
  assert.ok("problem" in routingDiff(INSTANCE, aliased), "an alias");
  // The planner's refusals: the loop's own commit, proven, is the reviewer's, and one that moves more is refused; anyone
  // else's teams change is the reviewer's.
  const refusals = (h, routingTune = true) => applyParts({ files: ["instance.yaml"], base: { "instance.yaml": INSTANCE }, head: { "instance.yaml": h }, routingTune }).refusals;
  const repos = head((t) => (t.members.kai.repos = ["acme/api"]));
  assert.deepEqual(refusals(repos), []);
  assert.deepEqual(refusals(head((t) => (t.members.kai.model = "~x/y")), false), []);
  assert.equal(refusals(head((t) => (t.members.kai.model = "~x/y"))).length, 1);
});

test("POST /v1/routing/<op>: only a kernel.routing module, serving a routing-tuner job's call in flight; the job comes from its own token", async (t) => {
  const seen = [];
  const routing = { evidence: async () => ({}), replay: () => ({}), tune: async (requester, task) => (seen.push({ requester, task }), {}), judge: async (requester, task) => (seen.push({ requester, task }), { open: null }) };
  let k;
  // A module's tool that forwards to the route with its own token and the caller assertion it was handed.
  const forward = (key) => async (msg, req) => {
    const r = await fetch(`${k.url}/v1/routing/${msg.params.arguments.op}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "x-aidenhq-caller": req.headers["x-aidenhq-caller"], "content-type": "application/json" }, body: "{}" });
    return { content: [{ type: "text", text: JSON.stringify({ status: r.status, json: await r.json() }) }] };
  };
  const fleet = await moduleServer(t, { key: "fleet-key", tools: ["go"], answer: forward("fleet-key") });
  const other = await moduleServer(t, { key: "other-key", tools: ["go"], answer: forward("other-key") });
  const conn = (m, url) => ({ url: `${url}/mcp`, auth_secret: `${m}_key`, module: m, returns: "trusted", tools: { read: ["go"], write: [], destructive: [] } });
  k = await kernel(t, {
    routing,
    agents: { steward: { id: "a-steward" }, eve: { id: "a-eve" } },
    grants: { "a-steward": { key: "fleet-steward", roles: ["kernel.routing-tuner"], tools: { fleet: ["go"], other: ["go"] } }, "a-eve": { key: "eve", tools: { fleet: ["go"] } } },
    modules: { modules: { fleet: { roles: ["kernel.routing"] } } },
    secrets: { fleet_key: "fleet-key", other_key: "other-key" },
    connections: { fleet: conn("fleet", fleet.url), other: conn("other", other.url) },
  });
  const go = async (who, c, op) => JSON.parse((await (await k.call(c, who, { method: "tools/call", params: { name: "go", arguments: { op } } })).json()).result.content[0].text);
  assert.deepEqual(await go("steward", "fleet", "judge"), { status: 200, json: { open: null } });
  assert.deepEqual([seen[0].requester.key, seen[0].requester.kind, seen[0].task], ["fleet-steward", "run", "TASK-1"]);
  assert.equal((await go("eve", "fleet", "judge")).status, 403, "an agent without routing-tuner");
  assert.equal((await go("steward", "other", "judge")).status, 403, "a module without kernel.routing");
  const bare = await fetch(`${k.url}/v1/routing/judge`, { method: "POST", headers: { authorization: "Bearer fleet-key" }, body: "{}" });
  assert.equal(bare.status, 401, "no call in flight");
  assert.equal(seen.length, 1);
});

test("the routing gate refuses a %YAML directive and a YAML 1.1 merge key", () => {
  const moved = INSTANCE.replace("kai: { name: Kai }", "kai: { name: Kai, repos: [acme/api] }");
  assert.ok("leaves" in routingDiff(INSTANCE, moved));
  assert.ok("problem" in routingDiff(INSTANCE, `%YAML 1.1\n---\n${moved}`));
  assert.ok("problem" in routingDiff(INSTANCE, moved.replace("kai: { name: Kai, repos: [acme/api] }", "kai: { <<: { name: Kai }, repos: [acme/api] }")));
});
