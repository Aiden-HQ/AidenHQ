// kernel.apply's planner (apply-tier.ts) through the write lifecycle: a module holding the role kernel.apply files a release
// bump through writes.request like any requester; the kernel reads the commit from the code host, refuses what code refuses,
// lists the module authority it brings, and the executor lands it once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApply } from "../src/apply.ts";
import { PRODUCT_COMMITS_CHARS, createApplyPlanner, providerRemovalRefusal } from "../src/apply-tier.ts";
import { KERNEL_KINDS } from "../src/kinds.ts";
import { SETTINGS, UPDATER, openRecords } from "../src/records.ts";
import { computeTier } from "../src/tier.ts";
import { createWrites } from "../src/writes.ts";

const [OLD, NEW, COMMIT] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const yaml = (product) => `product: ${product}\nmodules: [core]\n`;
const BUMP = { repo: "acme/aidenhq-instance", branch: "fleet/release-acme-7", sha: COMMIT };
const codehost = { kind: "module", module: "github", roles: ["kernel.tasks", "kernel.apply"], tools: {} };
const NEW_AUTHORITY = { modules: { acme: { base: { name: "acme" }, head: { name: "acme", privileged: ["git-credential"] }, codeChanged: false } }, marketplaces: [] };

/** One kernel: records, the planner over a fake code host and product git, the executor over a fake host that counts. */
function kernel({ sides = undefined, modules = { modules: {}, marketplaces: [] }, reviewer = "approve", texts = { base: yaml(OLD), head: yaml(NEW) }, files = ["instance.yaml"], verifyRelease = async () => null, autonomy = "full", preflight = undefined, log = async () => "bbbbbbb feat: something (#1)", productRepo = undefined, product = "acme/aidenhq" } = {}) {
  const h = { reads: 0, lands: [], launches: [], gens: [] };
  // The commit as the code host reads it, at plan and again at the land.
  const commit = () => ({ base: "e".repeat(40), files, texts: { base: { "instance.yaml": texts.base }, head: { "instance.yaml": texts.head } }, diff: files.length ? `-product: ${OLD}\n+product: ${NEW}\n` : "" });
  const planner = createApplyPlanner({
    instanceRepo: () => "acme/aidenhq-instance",
    read: async (s) => (h.reads++, h.read = s, commit()),
    productRepo, product: { onMain: async () => true, isAncestor: async (a, b) => a === OLD && b === NEW, log },
    modules: () => modules, verifyRelease, ...(preflight ? { preflight } : {}), ownerSettings: () => ["autonomy", "spend_day_usd"], ...(sides ? { sides: async () => sides } : {}),
  });
  const records = openRecords(join(mkdtempSync(join(tmpdir(), "apply-plan-")), "kernel.db"));
  const applies = createApply({
    // Each launch is an apply that ends at once in a good generation of the instance's main, which contains the commit.
    db: records.db, pollMs: 5, generations: () => h.gens, contains: async () => true, tail: async () => "",
    codehost: { read: async () => commit(), land: async (s) => (h.lands.push(s), { landed: s.sha }) },
    launch: async (u, args) => { h.launches.push([u, ...(args ?? [])]); h.gens.push({ n: h.gens.length + 1, instance: "e".repeat(40), health: "good" }); },
    unit: async () => ({ loaded: false, active: "inactive", sub: "dead", result: "" }),
  });
  // kernel.apply is the kernel's own kind, planned and executed here.
  const writes = createWrites({
    records, registry: () => ({ "kernel.apply": KERNEL_KINDS["kernel.apply"] }), connections: () => ({}), secret: () => "", resolver: {},
    repos: () => ({ product, instance: "acme/aidenhq-instance" }),
    reviews: { request: async () => ({ decision: reviewer, reason: "read it", model: "~acme/reviewer" }) },
    onTask: { open: async () => true, notify: async () => {} }, replay: async () => ({ ok: false, text: "" }),
    native: { "kernel.apply": applies.execute }, planners: { "kernel.apply": planner }, resume: ["kernel.apply"], autonomy: () => autonomy,
  });
  return { h, records, writes };
}
const settle = () => new Promise((r) => setTimeout(r, 50));

test("a release bump files kernel.apply, planned from the code host's read: the reviewer's, the owner's under autonomy off", async () => {
  const k = kernel();
  const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual(r.args, { ...BUMP, files: ["instance.yaml"] });
  assert.deepEqual([r.tier, r.state, r.rule], [1, "review", null]);
  assert.match(r.card.details, /<<<PRODUCT_COMMITS\nProduct commits the pin move brings, already on the product's main \(code's account, not the change under review\):\nProduct upgrade aaaaaaaaa → bbbbbbbbb, adding these commits:\nbbbbbbb feat: something \(#1\)\nPRODUCT_COMMITS>>>/);
  // The reviewer gets the same roll-up as its own field, so it shows it apart from the diff a finding may quote.
  assert.equal(r.context?.productCommits, "<<<PRODUCT_COMMITS\nProduct commits the pin move brings, already on the product's main (code's account, not the change under review):\nProduct upgrade aaaaaaaaa → bbbbbbbbb, adding these commits:\nbbbbbbb feat: something (#1)\nPRODUCT_COMMITS>>>");
  assert.ok(r.card.details.includes(r.context!.productCommits!), "the card's copy is the same text the reviewer removes");
  assert.equal(k.h.lands.length, 0, "nothing lands before the reviewer");
  const off = await kernel({ autonomy: "off" }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual([off.tier, off.rule], [2, "autonomy-off"]);
  // Only a module holding the role files it, and only for a kernel kind the kernel plans: a role named after another
  // module's kind grants nothing.
  await assert.rejects(k.writes.request({ ...codehost, roles: ["kernel.tasks"] }, { kind: "kernel.apply", args: BUMP, task: "TASK-1" }), /no grant on kernel.apply/);
  const merge = { module: "github", floor: 0, tools: [], executor: { url: "http://codehost-github:8100/x", auth_secret: "k" } };
  const other = createWrites({ records: k.records, registry: () => ({ "github.merge": merge, "kernel.apply": KERNEL_KINDS["kernel.apply"] }), connections: () => ({}), secret: () => "", resolver: {}, onTask: { open: async () => true, notify: async () => {} }, replay: async () => ({}) });
  await assert.rejects(other.request({ kind: "module", module: "acme", roles: ["github.merge"], tools: {} }, { kind: "github.merge", args: {}, task: "TASK-1" }), /no grant on github.merge/);
  await assert.rejects(other.request({ ...codehost, roles: ["kernel.apply"] }, { kind: "kernel.apply", args: BUMP, task: "TASK-1" }), /no write kind kernel.apply/, "no planner: not filed");
});

test("a pin move of thousands of commits plans under DETAILS_MAX: the roll-up caps, says how many more, links the compare, and stays byte-identical for the reviewer", async () => {
  // 2,000 subjects, ~50 characters each: ~100k characters, more than the 80k cap the raw log would blow.
  const lines = Array.from({ length: 2_000 }, (_, i) => `bbbbbbb feat: product change number ${i} with a subject that fills a line`);
  const k = kernel({ log: async () => lines.join("\n"), productRepo: "Aiden-HQ/AidenHQ" });
  const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.ok(r.card.details.length <= 80_000, `${r.card.details.length} characters`);
  const rollup = r.context?.productCommits;
  assert.equal(typeof rollup, "string");
  assert.equal(r.card.details.split(rollup).length, 2, "the card's copy is the same text the reviewer removes");
  const body = rollup.slice(rollup.indexOf("adding these commits:\n") + "adding these commits:\n".length, -"\nPRODUCT_COMMITS>>>".length).split("\n");
  assert.equal(body.slice(0, 60).length, 60);
  assert.match(body[0], /product change number 0 /);
  assert.equal(body[60], "...and 1940 more (2000 commits in all; compare https://github.com/Aiden-HQ/AidenHQ/compare/" + OLD + "..." + NEW + ")");
});

test("a roll-up of few but long subjects is capped by characters too, and the notice and compare link still fit", async () => {
  // 50 rows (under the row cap) of 290-character subjects: 14.5k characters, over the roll-up's character budget.
  const lines = Array.from({ length: 50 }, (_, i) => `bbbbbbb feat: ${i} ${"x".repeat(280)}`);
  const k = kernel({ log: async () => lines.join("\n"), productRepo: "Aiden-HQ/AidenHQ" });
  const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  const rollup = r.context?.productCommits;
  assert.ok(rollup.length <= PRODUCT_COMMITS_CHARS + 400, `${rollup.length} characters`);
  assert.match(rollup, /\.\.\.and \d+ more \(50 commits in all; compare https:\/\/github\.com\/Aiden-HQ\/AidenHQ\/compare\//);
  assert.equal(r.card.details.split(rollup).length, 2, "the card's copy is the same text the reviewer removes");
});

test("a rollback's compare link points the way its log reads (to...from), so it shows the commits it removes", async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `bbbbbbb feat: change ${i}`);
  // A rollback: from contains to, and the log is to..from.
  const k = kernel({ log: async () => lines.join("\n"), productRepo: "Aiden-HQ/AidenHQ", texts: { base: yaml(NEW), head: yaml(OLD) } });
  const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.match(r.context.productCommits, new RegExp(`compare https://github\\.com/Aiden-HQ/AidenHQ/compare/${OLD}\\.\\.\\.${NEW}`));
});

test("only a full-sha pair of pins with a plain product repo gets a compare link: anything else is left out", async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `bbbbbbb feat: change ${i}`);
  const rollup = async (o) => (await kernel({ log: async () => lines.join("\n"), ...o }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" })).context.productCommits;
  // No product repo known: capped, but no link.
  assert.doesNotMatch(await rollup({}), /compare/);
  // A pin from the instance config that is not a full sha never reaches the card's URL.
  const odd = { base: yaml("a".repeat(39) + "z"), head: yaml(NEW) };
  assert.doesNotMatch(await rollup({ productRepo: "Aiden-HQ/AidenHQ", texts: odd }), /compare|zzzz/);
});

test("a job's kernel.apply is read from, and names, the job's own workspace", async () => {
  const k = kernel();
  // A kernel job's identity (identity.ts): a run whose token names kernel.apply, on its task, in its row's workspace.
  const job = { kind: "run", agent: "agent-1", key: "fleet-engineer", name: "fleet-engineer", roles: [], tools: {}, writes: ["kernel.apply"], task: "TASK-1", workspace: "ACME-7", credential: "" };
  const r = await k.writes.request(job, { kind: "kernel.apply", args: BUMP, task: "OTHER-9" });
  assert.equal(r.identifier, "ACME-7");
  assert.equal(r.task, "TASK-1");
  assert.equal(k.h.read.workspace, "ACME-7");
  await assert.rejects(k.writes.request({ ...job, writes: [] }, { kind: "kernel.apply", args: BUMP }), /no grant on kernel.apply/);
});

test("new module authority is the AI reviewer's under full autonomy; an owner-held setting or a wider grants override is the owner's after it; autonomy off is the owner's", async () => {
  const role = (official) => ({ modules: { acme: { base: { name: "acme" }, head: { name: "acme", roles: { requests: ["kernel.work-read"] } }, codeChanged: false, ...(official ? { official: true } : {}) } }, marketplaces: [] });
  const tierOf = async (o) => { const r = await kernel(o).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" }); return [r.tier, r.merit, r.state, r.rule]; };
  // Settings move without the pin (a pin move lands alone).
  const settings = (b, h) => ({ base: `${yaml(OLD)}settings: ${b}\n`, head: `${yaml(OLD)}settings: ${h}\n` });
  for (const o of [{ modules: NEW_AUTHORITY }, { modules: role(true) }, { modules: role(false) }, { texts: settings("{ timezone: UTC }", "{ timezone: Asia/Dubai }") }]) {
    const [tier, , state] = await tierOf(o);
    assert.deepEqual([tier, state], [1, "review"], JSON.stringify(o).slice(0, 80));
  }
  // An owner-held setting (writers: [owner]) in either direction, and a grants override that gives an agent a tool it lacked.
  const grant = (tools) => ({ base: `${yaml(OLD)}`, head: `${yaml(OLD)}overrides: { agents: { aide: { connections: { mail: [${tools}] } } } }\n` });
  const widened = { before: {}, after: {}, files: [], tools: { before: { aide: ["mail.read"] }, after: { aide: ["mail.read", "mail.send"] } } };
  // And a module turned off (a local one too: only instance.yaml changes) whose write check or reviewer then stops running.
  const lost = (after) => ({ texts: { base: yaml(OLD), head: `${yaml(OLD)}modules_removed: [guard]\n` }, sides: { before: {}, after: {}, files: [], enforcement: { before: ["check guard.no-force-push", "the AI reviewer (ai-reviewer)"], after } } });
  for (const o of [{ texts: settings("{ autonomy: tier0 }", "{ autonomy: full }") }, { texts: settings("{ spend_day_usd: 20 }", "{ spend_day_usd: 10 }") }, { texts: grant("read, send"), sides: widened }, lost(["the AI reviewer (ai-reviewer)"]), lost(["check guard.no-force-push"])])
    assert.deepEqual(await tierOf(o), [1, 2, "review", "owner-authority"], JSON.stringify(o).slice(0, 80));
  // A narrowing override is the reviewer's, and so is a change that keeps every check and the reviewer.
  assert.deepEqual(await tierOf(lost(["check guard.no-force-push", "the AI reviewer (ai-reviewer)"])), [1, 1, "review", null]);
  assert.deepEqual(await tierOf({ texts: grant("read"), sides: { before: {}, after: {}, files: [], tools: { before: { aide: ["mail.read", "mail.send"] }, after: { aide: ["mail.read"] } } } }), [1, 1, "review", null]);
  assert.deepEqual(await tierOf({ modules: role(false), autonomy: "off" }), [2, 1, "owner", "autonomy-off"]);
  await assert.rejects(tierOf({ texts: { base: `${yaml(OLD)}settings: { a: 1 }\n`, head: `${yaml(NEW)}settings: { a: 2 }\n` } }), /a product pin move lands alone/);
  // The reviewer's yes runs it: no owner card.
  const k = kernel({ modules: NEW_AUTHORITY });
  const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual(r.args.authority, ["acme: adds privileged git-credential (owner)"]);
  assert.equal((await k.writes.review(r.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} })).record.state, "approved");
  for (let i = 0; i < 100 && k.records.get(r.id).state !== "done"; i++) await settle();
  assert.equal(k.records.get(r.id).state, "done", k.records.get(r.id).outcome?.text);
  // The owner's earlier no on the task holds at full autonomy.
  assert.deepEqual([computeTier({ floor: 1, raise: { tier: 2, rule: "release-pin" }, priorVeto: true, autonomy: "full" }).tier, computeTier({ floor: 1, raise: { tier: 2, rule: "release-pin" }, autonomy: "full" }).tier], [2, 1]);
});

test("new authority from a marketplace's module or a fork: the AI reviewer reads it, then the owner decides; a local module's stays the reviewer's", async () => {
  const role = (origin) => ({ modules: { acme: { base: { name: "acme" }, head: { name: "acme", roles: { requests: ["kernel.work-read"] } }, codeChanged: false, ...(origin ? { origin: { head: origin } } : {}) } }, marketplaces: [] });
  for (const [verdict, code, state] of [["approve", "clean", "owner"], ["reject", "malicious", "rejected"]]) {
    const k = kernel({ modules: role("acme at 0123456789ab (tier unlisted)") });
    const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
    assert.deepEqual([r.tier, r.merit, r.state, r.cap?.by], [1, 2, "review", "foreign-authority"]);
    // The reviewer's yes is a note and the owner decides; its reject goes back to the agent, as anywhere.
    const out = await k.writes.review(r.id, { verdict: { decision: verdict, code, reason: "read it", model: "~acme/model-a" }, request: {} });
    assert.equal(out.record.state, state, verdict);
    if (verdict === "approve") assert.match(String(out.record.review), /^Shadow \(authority only the owner grants: the owner decides\)/);
  }
  const local = await kernel({ modules: role(undefined) }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual([local.tier, local.state, local.cap ?? null], [1, "review", null]);
});

test("no apply runs twice: the same bump filed again is the same record, and runs and restarts launch it once", async () => {
  const k = kernel();
  const r = await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.equal((await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" })).id, r.id);
  assert.equal(k.records.list(["review", "owner", "approved", "claimed", "done"], 100, { task: "TASK-1" }).length, 1);
  await k.writes.review(r.id, { verdict: { decision: "approve", code: "clean", reason: "fine", model: "~acme/model-a" }, request: {} });
  await Promise.all([k.writes.run(r.id), k.writes.run(r.id), k.writes.reconcile()]);
  for (let i = 0; i < 100 && k.records.get(r.id).state !== "done"; i++) await settle();
  await k.writes.reconcile();
  await settle();
  assert.equal(k.records.get(r.id).state, "done");
  assert.deepEqual([k.h.lands.length, k.h.launches.length], [1, 1]);
});

test("the apply args schema lets the updater's empty re-apply through, and no one else's", async () => {
  const k = kernel({ files: [], texts: { base: yaml(OLD), head: yaml(OLD) } });
  const r = await k.writes.fileKernel("kernel.apply", { args: { ...BUMP, reapply: true }, task: "TASK-1", requester: UPDATER });
  assert.deepEqual([r.args.reapply, r.args.files], [true, []]);
  await assert.rejects(k.writes.request(codehost, { kind: "kernel.apply", args: { ...BUMP, reapply: true }, task: "TASK-1" }), /reapply is only the updater/);
});

test("a same-pin re-apply is an empty commit only the updater's flag allows", async () => {
  const texts = { base: { "instance.yaml": yaml(OLD) }, head: { "instance.yaml": yaml(OLD) } };
  const planner = createApplyPlanner({
    instanceRepo: () => "acme/aidenhq-instance",
    read: async () => ({ files: [], texts, diff: "" }),
    product: { onMain: async () => true, isAncestor: async () => true, log: async () => "" }, modules: () => ({}),
  });
  await assert.rejects(planner({ args: BUMP }), /changes nothing against the instance's main/);
  const p = await planner({ args: { ...BUMP, reapply: true }, requester: UPDATER });
  assert.deepEqual([p.args.reapply, p.args.files], [true, []]);
  assert.match(p.card.sentence, /Re-apply the pin already on main/);
  // A requester's own `retry` is never code's fact: it doesn't make an empty commit applyable.
  await assert.rejects(planner({ args: { ...BUMP, retry: true } }), /retry is set by the planner/);
});

test("a commit already on the instance's main is applied again when its newest generation was refused, never when it failed", async () => {
  const texts = { base: { "instance.yaml": yaml(OLD) }, head: { "instance.yaml": yaml(OLD) } };
  // The commit is its own base: it is on the instance's main, and its diff against main is empty.
  const gens = (...health: string[]) => () => health.map((h, i) => ({ n: i + 1, instance: COMMIT, health: h }));
  const planner = (generations?: () => { n: number; instance?: string; health?: string }[], main = COMMIT) =>
    createApplyPlanner({
      instanceRepo: () => "acme/aidenhq-instance",
      read: async () => ({ files: [], texts, diff: "", base: COMMIT, main }),
      product: { onMain: async () => true, isAncestor: async () => true, log: async () => "" }, modules: () => ({}),
      ...(generations ? { generations } : {}),
    });
  const p = await planner(gens("good", "refused"))({ args: BUMP });
  assert.deepEqual([p.args.retry, p.args.files], [true, []]);
  // A failed generation stays held until main moves: nothing is switched on a retry, and the host reverts a failed apply.
  await assert.rejects(planner(gens("refused", "failed"))({ args: BUMP }), /changes nothing against the instance's main/);
  await assert.rejects(planner(gens("refused", "pending"))({ args: BUMP }), /changes nothing against the instance's main/);
  await assert.rejects(planner(gens("good"))({ args: BUMP }), /changes nothing against the instance's main/);
  await assert.rejects(planner()({ args: BUMP }), /changes nothing against the instance's main/);
  // A refused generation of another commit says nothing about this one.
  const other = () => [{ n: 1, instance: OLD, health: "refused" }];
  await assert.rejects(planner(other)({ args: BUMP }), /changes nothing against the instance's main/);
  // Main moved past this commit: the retry applies main's tip, never this older commit under a card that names only it.
  await assert.rejects(planner(gens("good", "refused"), OLD)({ args: BUMP }), /changes nothing against the instance's main/);
});

test("a retry applies exactly its commit at execution: the host is told it, and a main that moved past it is not applied", async () => {
  const texts = { base: { "instance.yaml": yaml(OLD) }, head: { "instance.yaml": yaml(OLD) } };
  const gens = () => [{ n: 1, instance: COMMIT, health: "refused" }];
  const planner = createApplyPlanner({
    instanceRepo: () => "acme/aidenhq-instance",
    read: async () => ({ files: [], texts, diff: "", base: COMMIT, main: COMMIT }),
    product: { onMain: async () => true, isAncestor: async () => true, log: async () => "" }, modules: () => ({}), generations: gens,
  });
  const records = openRecords(join(mkdtempSync(join(tmpdir(), "apply-retry-")), "kernel.db"));
  const launches: string[][] = [];
  const h = { gens: [...gens()] as { n: number; instance?: string; health?: string }[] };
  const applies = createApply({
    db: records.db, pollMs: 5, generations: () => h.gens, contains: async () => true, tail: async () => "",
    codehost: { read: async () => ({ files: [], texts, diff: "", base: COMMIT, main: COMMIT }), land: async (s) => ({ landed: s.sha }) },
    launch: async (u, args) => { launches.push([u, ...(args ?? [])]); h.gens.push({ n: h.gens.length + 1, instance: "e".repeat(40), health: "good" }); },
    unit: async () => ({ loaded: false, active: "inactive", sub: "dead", result: "" }),
  });
  const plan = await planner({ args: BUMP });
  assert.equal(plan.args.retry, true);
  // The record carries the retry flag to the executor, which launches the host with the commit its card names.
  const rec = { id: "r1", kind: "kernel.apply", args: plan.args, targets: { content: undefined } };
  const out = await applies.execute(rec);
  assert.equal(out.ok, true);
  assert.deepEqual(launches[0]?.slice(1), [COMMIT]);
  assert.equal(h.gens.at(-1)?.n, 2);
});

test("a change the rules refuse is refused at filing, saying why", async () => {
  // A pin off the product's main, and a file outside the instance config.
  const off = createApplyPlanner({
    instanceRepo: () => "acme/aidenhq-instance",
    read: async () => ({ files: ["instance.yaml"], texts: { base: { "instance.yaml": yaml(OLD) }, head: { "instance.yaml": yaml(NEW) } }, diff: "x" }),
    product: { onMain: async () => false, isAncestor: async () => false, log: async () => "" }, modules: () => ({}),
  });
  await assert.rejects(off({ args: BUMP }), /is not on the product's main/);
  const stray = createApplyPlanner({ instanceRepo: () => "acme/aidenhq-instance", read: async () => ({ files: ["ops/apply-config.sh"], texts: { base: {}, head: {} }, diff: "x" }), product: {}, modules: () => ({}) });
  await assert.rejects(stray({ args: BUMP }), /outside the instance config/);
  // Only the configured instance repo, whatever the requester names; the record carries the configured spelling.
  await assert.rejects(stray({ args: { ...BUMP, repo: "acme/aidenhq" } }), /lands only on the instance repo \(acme\/aidenhq-instance\), not acme\/aidenhq/);
  const k = kernel();
  await assert.rejects(k.writes.request(codehost, { kind: "kernel.apply", args: { ...BUMP, repo: "evil/aidenhq-instance" }, task: "TASK-1" }), /lands only on the instance repo/);
  assert.equal((await k.writes.request(codehost, { kind: "kernel.apply", args: { ...BUMP, repo: "ACME/AidenHQ-Instance" }, task: "TASK-1" })).args.repo, "acme/aidenhq-instance");
});

// Release updates (docs/design/release-updates.md): only the kernel's updater, moving to exactly the pin its own verification
// of that release writes, while auto-updates are on, is the reviewer's; any other release move is the owner's.
test("a release move is the reviewer's only as the updater's verified move under auto-updates; any other is the owner's below full autonomy", async () => {
  const rel = (product, name, sha, auto = "on") => `product: ${product}\nrelease: { name: "${name}", source: { source: github, repo: Aiden-HQ/aidenhq-distro }, sha: ${sha} }\nmodules: [core]\nsettings: { auto_update: "${auto}" }\n`;
  const [D2, D3] = ["d2".repeat(20), "d3".repeat(20)];
  const texts = { base: rel(OLD, "2026.11.2", D2), head: rel(NEW, "2026.11.3", D3) };
  const asked = [];
  // The updater's verification of 2026.11.3 at D3 on this base writes exactly the head.
  const verified = async (base, name, sha) => (asked.push([name, sha]), base === texts.base && name === "2026.11.3" && sha === D3 ? texts.head : null);
  const tierOf = async (k, filer) => { const r = filer === "updater" ? await k.writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER }) : await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" }); return [r.tier, r.rule]; };
  assert.deepEqual(await tierOf(kernel({ texts, verifyRelease: verified }), "updater"), [1, null], "the updater's verified move");
  assert.deepEqual(asked.at(-1), ["2026.11.3", D3], "verified by the planner, at the head's release and sha");
  // The record says so (args.release, on its card): the owner's request for that release, its official modules' authority
  // included, as code found it; never for anyone else's move, an unverified one, or with auto-updates off.
  const releaseOf = async (k, filer) => (filer === "updater" ? await k.writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER }) : await k.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" })).args.release;
  // An official release that relaxes a gate (a tool that now skips the AI reviewer) alongside new authority (owner, 2026-12-03).
  const mail = (unreviewed) => ({ mail: { tools: { destructive: ["mail_mark"], ...(unreviewed ? { unreviewed: ["mail_mark"] } : {}) } } });
  const withAuthority = { modules: { acme: { base: { name: "acme", connections: mail(false) }, head: { name: "acme", writes: { post: {} }, connections: mail(true) }, codeChanged: false, official: true } }, marketplaces: [] };
  const filed = await kernel({ texts, verifyRelease: verified, modules: withAuthority }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER });
  assert.equal(filed.args.release, "2026.11.3");
  assert.deepEqual([filed.tier, filed.args.authority], [1, ["acme: adds write kind post (review)", "acme: connection mail: mail_mark skips the AI reviewer (review)"]]);
  // The reviewer reads both after the diff (its request's diff is the card's details), every authority line whole.
  assert.match(filed.card.details, /Release update \(computed by code\): the kernel's updater moves this instance to release 2026\.11\.3[^\n]*auto-updates are on[^\n]*\n\nOfficial update \(computed by code\): [^\n]*\n\nModule changes \(the authority diff[^\n]*\nacme: adds write kind post \(review\)/);
  // The owner's auto-update takes the official release's new authority (owner, 2026-11-20): under any autonomy the
  // AI reviewer (never the owner) judges only whether the update is malicious or
  // compromised; every line reaches it whole.
  const tools = Array.from({ length: 30 }, (_, i) => `primer_tool_number_${i}`);
  const official = { modules: { acme: { base: { name: "acme", connections: { primer: { tools: { write: [] } } } }, head: { name: "acme", writes: { post: {} }, connections: { primer: { tools: { write: tools } } }, agents: { bot: { connections: { primer: tools } } } }, codeChanged: true, official: true } }, marketplaces: [] };
  const taken = await kernel({ texts, verifyRelease: verified, modules: official, autonomy: "tier0" }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER });
  assert.deepEqual([taken.tier, taken.rule], [1, null]);
  assert.ok(taken.card.reason.length <= 300, taken.card.reason);
  const noCode = { modules: { acme: { ...official.modules.acme, codeChanged: false } }, marketplaces: [] };
  const plain = await kernel({ texts, verifyRelease: verified, modules: noCode, autonomy: "tier0" }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER });
  assert.deepEqual([plain.tier, plain.rule], [1, null]);
  assert.ok(taken.args.authority.some((l) => l.length > 300 && l.includes(tools.at(-1)) && l.endsWith("(review)")), "a long line, whole");
  assert.ok(taken.args.authority.includes("code changes in acme (review)"));
  assert.match(taken.card.details, new RegExp(`${tools.at(-1)}[^\\n]*\\(review\\)`));
  // The same move by anyone else, or a module that isn't official: the reviewer's too.
  const mine = await kernel({ texts, verifyRelease: verified, modules: official, autonomy: "tier0" }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.equal(mine.tier, 1);
  const third = { modules: { acme: { ...official.modules.acme, official: false } }, marketplaces: [] };
  const notOurs = await kernel({ texts, verifyRelease: verified, modules: third }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER });
  assert.equal(notOurs.tier, 1);
  // An official update is the product's own reviewed code (owner, 2026-12-03): its lines are never the owner's. A module that
  // isn't official keeps its owner lines and gets no Official update fact.
  assert.match(notOurs.card.details, /\(owner\)/);
  assert.doesNotMatch(notOurs.card.details, /Official update/);
  const other = await kernel({ texts, verifyRelease: verified, modules: withAuthority }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  // Anyone else's release move isn't verified, so it runs images nobody checked: not an official update.
  assert.match(other.card.details, /Module changes[^\n]*\nacme: adds write kind post \(owner\)/);
  assert.doesNotMatch(other.card.details, /Official update/);
  assert.doesNotMatch(other.card.details, /Release update/);
  assert.equal(await releaseOf(kernel({ texts, verifyRelease: verified }), "module"), undefined);
  assert.equal(await releaseOf(kernel({ texts, verifyRelease: async () => null, autonomy: "tier0" }), "updater"), undefined);
  // Anyone else filing the same move (an agent's job, a module): the reviewer's, and never verified for them.
  asked.length = 0;
  assert.deepEqual(await tierOf(kernel({ texts, verifyRelease: verified, autonomy: "tier0" }), "module"), [1, null]);
  assert.equal(asked.length, 0);
  // A release the updater's checks refuse, or one with more edited along with it: the reviewer's too.
  assert.deepEqual(await tierOf(kernel({ texts, verifyRelease: async () => null, autonomy: "tier0" }), "updater"), [1, null]);
  const off = { base: rel(OLD, "2026.11.2", D2, "off"), head: rel(NEW, "2026.11.3", D3, "off") };
  assert.equal(await releaseOf(kernel({ texts: off, verifyRelease: async () => off.head, autonomy: "tier0" }), "updater"), undefined);
  assert.equal(UPDATER.kind, "kernel", "a kind no token yields (identity.ts: run, job, module)");
  // The autonomy cap limits agents' writes: under `off` the updater's verified move stays the reviewer's (the owner's standing
  // authority, auto_update), while anyone else's same move is the owner's as before.
  assert.deepEqual(await tierOf(kernel({ texts, verifyRelease: verified, autonomy: "off" }), "updater"), [1, null]);
  assert.deepEqual(await tierOf(kernel({ texts, verifyRelease: verified, autonomy: "off" }), "module"), [2, "autonomy-off"]);
  // ...and the reviewer's yes runs it: no owner card, no shadow note.
  const k = kernel({ texts, verifyRelease: verified, autonomy: "off" });
  const r = await k.writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER });
  const { record } = await k.writes.review(r.id, { verdict: { decision: "approve", code: "clean", reason: "verified", model: "~acme/model-a" }, request: {} });
  assert.equal(record.state, "approved");
  await settle();
  assert.equal(k.h.lands.length, 1, "landed on the reviewer's yes");
});

test("the provider-removal rule: a change that turns the active provider's module off is refused, one that leaves it alone is not", () => {
  const active = "chatgpt", mod = "models-chatgpt";
  const off = (head, base) => providerRemovalRefusal(head, base, active, mod);
  // Off by a modules_removed entry, or by the change dropping its modules: listing: refused.
  assert.match(off("modules: [core]\nmodules_removed: [models-chatgpt]\n", "modules: [core, models-chatgpt]\n")!, /models-chatgpt provides the active model provider \(chatgpt\)/);
  assert.match(off("modules: [core]\n", "modules: [core, models-chatgpt]\n")!, /models-chatgpt provides the active model provider/);
  // Still enabled (listed, or by a requires this rule doesn't resolve): never refused here.
  assert.equal(off("modules: [core, models-chatgpt]\n", "modules: [core]\n"), undefined);
  assert.equal(off("modules: [core, models-chatgpt]\nmodules_removed: [models-claude]\n", "modules: [core, models-chatgpt]\n"), undefined);
  // A bundle member is enabled in memory, never listed in modules: (scripts/modules.ts): a head that never listed it is not a
  // removal, so an unrelated change to such an instance still applies.
  assert.equal(off("modules: [core]\nsettings: { timezone: UTC }\n", "modules: [core]\nsettings: { timezone: Dubai }\n"), undefined);
  assert.equal(off("modules: [core]\n", "modules: [core]\n"), undefined);
  // No base (a new file) says nothing about a drop; only an explicit modules_removed refuses there.
  assert.equal(off("modules: [core]\n", undefined), undefined);
  // No active provider, no active module, or no instance.yaml: nothing to refuse.
  assert.equal(off(undefined, "modules: [core, models-chatgpt]\n"), undefined);
  assert.equal(providerRemovalRefusal("modules: []\n", "modules: []\n", undefined, mod), undefined);
  assert.equal(providerRemovalRefusal("modules: []\n", "modules: []\n", active, undefined), undefined);
});

test("a release verification that is temporarily unavailable is retried (503), never taken as a refused move (422)", async () => {
  const rel = (product, name, sha) => `product: ${product}\nrelease: { name: "${name}", source: { source: github, repo: Aiden-HQ/aidenhq-distro }, sha: ${sha} }\nmodules: [core]\nsettings: { auto_update: "on" }\n`;
  const [D2, D3] = ["d2".repeat(20), "d3".repeat(20)];
  const texts = { base: rel(OLD, "2026.11.2", D2), head: rel(NEW, "2026.11.3", D3) };
  // GitHub times out during the planner's verification: no answer yet, so filing the updater's move is a retryable 503, not the
  // 422 a marketplace removal read as an unrelated edit would be (which drops the release and records it failed for good).
  const timedOut = async () => { throw new Error("git fetch: operation timed out"); };
  const refused = async () => null;
  for (const verifyRelease of [timedOut, refused]) {
    const e = await kernel({ texts, verifyRelease }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: UPDATER }).then(() => undefined, (x) => x);
    if (verifyRelease === timedOut) assert.deepEqual([e.status, e.type], [503, "unavailable"], "a temporary failure is filed again");
    else assert.equal(e, undefined, "a verified-away release is not refused: it is just not the updater's verified move");
  }
});

test("the owner's settings change is capped like anyone's, unless saved in his board session: then his save decides it", async () => {
  const texts = { base: `product: ${OLD}\nmodules: [core]\nsettings: { autonomy: "off" }\n`, head: `product: ${OLD}\nmodules: [core]\nsettings: { autonomy: "full" }\n` };
  const r = await kernel({ texts, autonomy: "off" }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: SETTINGS });
  assert.deepEqual([r.tier, r.merit, r.rule, r.state], [2, 2, "autonomy-off", "owner"], "autonomy off: the owner's");
  // Any change is capped: under off it waits for the owner.
  const plain = { base: texts.base, head: `product: ${OLD}\nmodules: [core]\nsettings: { autonomy: "off", timezone: UTC }\n` };
  assert.equal((await kernel({ texts: plain, autonomy: "off" }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: SETTINGS })).tier, 2);
  // Saved in his signed-in board session (the account the kernel checked), it is his own approval: decided as his account at
  // filing, never with the reviewer, and it runs.
  const k = kernel({ texts, autonomy: "off" });
  const saved = await k.writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: SETTINGS, owner: { account: "acct-1", via: "save" } });
  assert.deepEqual([saved.tier, saved.merit, saved.state, saved.decided_by, saved.via], [2, 2, "approved", "account:acct-1", "save"]);
  await settle();
  assert.equal(k.h.lands.length, 1, "landed on his save");
  // An owner-held setting (autonomy is one) saved by the owner at full autonomy: his save decides it at filing, no card.
  const full = await kernel({ texts }).writes.fileKernel("kernel.apply", { args: BUMP, task: "TASK-1", requester: SETTINGS, owner: { account: "acct-1", via: "save" } });
  assert.deepEqual([full.state, full.decided_by], ["approved", "account:acct-1"]);
});

// The test-user sign-in identity (docs/design/access.md, "Test-user sign-in"): the apply that names one is the owner's own
// Tier 2 card, and its card says in plain language which email and apps it adds. Nothing else gets either.
test("an apply that adds or changes settings.edge.test_user plans a Tier 2 raise and says on its card which identity it adds", async () => {
  const edge = (testUser) => `${yaml(OLD)}settings:\n  edge:\n${testUser ? `    test_user: { email: ${testUser.email}, apps: [${testUser.apps.join(", ")}] }\n` : ""}`;
  const add = { base: edge(), head: edge({ email: "canary@aidenhq.test", apps: ["roadmap-keeper"] }) };
  // The plan itself: the raise the planner returns (writes.ts reads it for the tier).
  const plan = (texts) => createApplyPlanner({ instanceRepo: () => "acme/aidenhq-instance", read: async () => ({ files: ["instance.yaml"], texts: { base: { "instance.yaml": texts.base }, head: { "instance.yaml": texts.head } }, diff: "x" }), product: { onMain: async () => true, isAncestor: async () => false, log: async () => "" }, modules: () => ({ modules: {}, marketplaces: [] }) })({ args: BUMP });
  assert.deepEqual((await plan(add)).raise, { tier: 2, rule: "test-user-identity", reason: "adds or changes the instance's agent sign-in identity (settings.edge.test_user)" });
  const r = await kernel({ texts: add }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual([r.merit, r.rule], [2, "test-user-identity"], "the plan's raise");
  assert.match(r.card.reason!, /adds or changes the instance's agent sign-in identity \(settings\.edge\.test_user\)/);
  assert.match(r.card.changes, /Adds a test sign-in identity: canary@aidenhq\.test as a member of roadmap-keeper, for agents holding app-tester; read-only sessions of up to 60 minutes \(app_page_canary's one 15-minute submission writes\); every mint and revoke audited\.\nAn apply doesn't install the canary network or re-run the computers' rule: on an upgraded host, install ops\/vm\/canary-net\.sh and its aidenhq-canary-net\.service once, re-run ops\/vm\/computer-net\.sh/);
  // Changing the setting (another email, another app) raises it too, the line naming the new values.
  const changed = { base: add.head, head: edge({ email: "canary2@aidenhq.test", apps: ["roadmap-keeper", "notes"] }) };
  const c = await kernel({ texts: changed }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual([c.merit, c.rule], [2, "test-user-identity"]);
  assert.match(c.card.changes, /canary2@aidenhq\.test as a member of roadmap-keeper, notes/);
  // Another instance.yaml setting (or none at all): no raise, no line.
  for (const texts of [{ base: `${yaml(OLD)}settings: { timezone: UTC }\n`, head: `${yaml(OLD)}settings: { timezone: Europe/London }\n` }, { base: `${yaml(OLD)}settings: { timezone: UTC }\n`, head: `${yaml(OLD)}settings: { timezone: UTC }\n` }]) {
    const plain = await kernel({ texts }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
    assert.deepEqual([plain.tier, plain.merit, plain.rule], [1, 1, null]);
    assert.doesNotMatch(plain.card.changes, /test sign-in identity/);
  }
  // Rewriting the setting without changing the identity (key order, app order): no change, so no raise and no line.
  const reordered = { base: add.head, head: `${yaml(OLD)}settings:\n  edge:\n    test_user: { apps: [roadmap-keeper], email: canary@aidenhq.test }\n` };
  const same = await kernel({ texts: reordered }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual([same.tier, same.merit, same.rule], [1, 1, null]);
  assert.deepEqual((await plan(reordered)).raise, undefined);
  // Removing it: the head has no test_user, so neither the raise nor the line.
  const removed = await kernel({ texts: { base: add.head, head: edge() } }).writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual([removed.tier, removed.merit, removed.rule], [1, 1, null]);
  assert.doesNotMatch(removed.card.changes, /test sign-in identity/);
});

test("every pin move compiles the instance against the target before it is filed: the commit's own instance.yaml, a refusal, a retry", async () => {
  const seen = [];
  const ok = kernel({ preflight: async (o) => (seen.push(o), { ok: true }) });
  await ok.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" });
  assert.deepEqual(seen, [{ product: NEW, pin: NEW, instance: "e".repeat(40), instanceYaml: yaml(NEW) }]);
  const refused = kernel({ preflight: async () => ({ ok: false, error: "compile: unknown key foo" }) });
  await assert.rejects(refused.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" }), /doesn't compile against bbbbbbbbbbbb: compile: unknown key foo/);
  const down = kernel({ preflight: async () => { throw new Error("ETIMEDOUT"); } });
  await assert.rejects(down.writes.request(codehost, { kind: "kernel.apply", args: BUMP, task: "TASK-1" }), (e) => e.status === 503);
});
