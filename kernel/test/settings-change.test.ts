// The owner's typed settings change, end to end on a local instance repo (codehost-local's bare repo, as setup makes it, and the
// kernel's checkout of it): checked, written by the code host as a commit on main's head, and filed as a kernel.apply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { checkTyped, checkoutMain, createSettingsChanges, listsModule, planFiles } from "../src/settings-change.ts";
import { localApply } from "../../modules/codehost-local/src/apply.ts";
import { testGit as git } from "./git.ts";

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
const INSTANCE = "# the acme instance\nproduct: " + "a".repeat(40) + "\nmodules:\n  - chief-of-staff\n  - slack # chat\n  - glean\nsettings:\n  timezone: UTC\n  owner_name: Acme\n";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "settings-change-"));
  const src = join(dir, "src");
  mkdirSync(src);
  git(src, "init", "-q");
  writeFileSync(join(src, "instance.yaml"), INSTANCE);
  git(src, "add", "-A");
  git(src, "commit", "-qm", "init");
  const bare = join(dir, "inst.git");
  git(dir, "clone", "-q", "--bare", src, bare);
  const checkout = join(dir, "checkout");
  git(dir, "clone", "-q", bare, checkout);
  const product = join(dir, "product");
  mkdirSync(join(product, "modules"), { recursive: true });
  writeFileSync(join(product, "modules", "marketplace.json"), JSON.stringify({ bundle: ["chief-of-staff", "slack", "glean"] }));
  const config = join(dir, "config");
  mkdirSync(config);
  writeFileSync(join(config, "paperclip.yaml"), YAML.stringify({ settings: { timezone: { value: "UTC" } }, agents: { "reviewer-manager": { module: "code-review" }, lead: { module: "engineering" } } }));
  writeFileSync(join(config, "modules.json"), JSON.stringify([
    { name: "kernel", enabled: true, chosen: false, settings: { timezone: {} } },
    { name: "chief-of-staff", enabled: true, chosen: true },
    { name: "slack", enabled: true, chosen: true },
    { name: "glean", enabled: true, chosen: true },
    { name: "code-review", enabled: true, chosen: true, settings: { code_review: { type: "object", default: { repos: [] }, writers: ["reviewer-manager"] } } },
    { name: "github", enabled: true, chosen: true, settings: { github_fleet_org: { writers: ["reviewer-manager"] } } },
  ]));
  const host = localApply({ bare, instanceRepo: "local/acme-instance" });
  const filed = [];
  const apply = createSettingsChanges({
    product, configDir: config, instanceRepo: () => "local/acme-instance", main: checkoutMain(checkout),
    task: async (id) => (id === OTHER ? { identifier: "WOR-6", status: "todo", createdByUserId: "agent-user", labels: [{ name: "settings-change" }] } : { identifier: "WOR-5", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user",
    filed: (task) => filed.some((f) => f.task === task),
    write: (w) => host.write(w),
    file: async (args, task, requester, owner) => (filed.push({ args, task, ...(requester ? { by: requester.key } : {}), ...(owner ? { owner } : {}) }), { id: "k-0000000000000001", tier: owner ? 2 : 1, state: owner ? "approved" : "review" }),
    validate: async (module, settings) => (module === "kernel" && settings.timezone === "Mars/Base" ? { ok: false, errors: [{ field: "timezone", message: "no such timezone" }] } : { ok: true }),
    credentialAccount: async (c) => ("board" in c ? (c.board === "ahqu_owner" ? "acct-1" : undefined) : c.mcp.token === "mcp_owner" && c.mcp.resource === "https://board.example.com/mcp" ? "acct-1" : undefined),
  });
  const at = (sha) => YAML.parse(git(bare, "show", `${sha}:instance.yaml`));
  return { bare, host, apply, filed, at, config };
}
const TASK = "00000000-0000-4000-8000-000000000005";
const OTHER = "00000000-0000-4000-8000-000000000006";

test("turning off a default module edits only modules: and modules_removed, commits it and files one apply", async () => {
  const { bare, host, apply, filed, at } = setup();
  const main = git(bare, "rev-parse", "main");
  const r = await apply(TASK, [{ kind: "module", name: "slack", on: false }]);
  assert.deepEqual(filed, [{ args: { repo: "local/acme-instance", branch: "settings/wor-5", sha: r.sha }, task: TASK }]);
  assert.equal(git(bare, "rev-parse", "settings/wor-5"), r.sha);
  assert.equal(git(bare, "rev-parse", "main"), main, "nothing lands before the apply");
  assert.equal(git(bare, "diff", "--name-only", main, r.sha), "instance.yaml");
  const [before, after] = [at(main), at(r.sha)];
  assert.deepEqual(after.modules, ["chief-of-staff", "glean"]);
  assert.deepEqual(after.modules_removed, ["slack"]);
  assert.deepEqual({ ...after, modules: before.modules, modules_removed: undefined }, { ...before, modules_removed: undefined });
  assert.match(git(bare, "show", `${r.sha}:instance.yaml`), /^# the acme instance$/m, "comments stay");
  // The apply's land then puts exactly that commit on main.
  assert.deepEqual(await host.land({ repo: "local/acme-instance", branch: "settings/wor-5", sha: r.sha, official: { from: null, to: null } }), { landed: r.sha });
});

test("saved in the owner's board session or through his MCP sign-in, the change is decided as his account; a credential that doesn't check out is refused", async () => {
  const { apply, filed } = setup();
  const change = [{ kind: "setting", key: "timezone", value: "Asia/Dubai" }];
  const bad = [{ board: "ahqu_ended" }, { mcp: { token: "mcp_ended", resource: "https://board.example.com/mcp" } }, { mcp: { token: "mcp_owner", resource: "https://other.example.com/mcp" } }, "ahqu_owner", {}];
  for (const c of bad) await assert.rejects(apply(TASK, change, c), /sign-in has ended/);
  assert.equal(filed.length, 0, "an unchecked credential is refused, never put to the reviewer instead");
  const r = await apply(TASK, change, { board: "ahqu_owner" });
  assert.deepEqual([filed.at(-1).owner, r.state], [{ account: "acct-1", via: "save" }, "approved"]);
  const m = setup();
  const viaMcp = await m.apply(TASK, change, { mcp: { token: "mcp_owner", resource: "https://board.example.com/mcp" } });
  assert.deepEqual([m.filed.at(-1).owner, viaMcp.state], [{ account: "acct-1", via: "save" }, "approved"]);
});

test("a setting change sets exactly that key; an unknown kind or a stray field is refused before anything is written", async () => {
  const { bare, apply, filed, at } = setup();
  const main = git(bare, "rev-parse", "main");
  const r = await apply(TASK, [{ kind: "setting", key: "timezone", value: "Asia/Dubai" }]);
  const [before, after] = [at(main), at(r.sha)];
  assert.deepEqual(after, { ...before, settings: { ...before.settings, timezone: "Asia/Dubai" } });
  assert.equal(git(bare, "diff", "--numstat", main, r.sha), "1\t1\tinstance.yaml");
  await assert.rejects(apply(TASK, [{ kind: "setting", key: "timezone", value: "UTC" }]), /already written/, "one write per task");
  await assert.rejects(apply(OTHER, [{ kind: "setting", key: "timezone", value: "UTC" }]), /owner's own task/);
  for (const bad of [[{ kind: "setting", key: "constructor", value: "x" }], [{ kind: "agent", agent: "constructor", field: "model", value: "x" }], [{ kind: "yaml", text: "modules: []" }], [{ kind: "setting", key: "timezone", value: "UTC", also: 1 }], [{ kind: "setting", key: "api_token", value: "x" }], [{ kind: "module", name: "slack", on: true }]])
    await assert.rejects(apply("00000000-0000-4000-8000-000000000007", bad), (e) => e.status === 422 && !/already written|own task/.test(e.message));
  assert.equal(filed.length, 1);
});

test("on a team, the record's settings edit teams.<t>.defaults, a member's its entry; the rest is refused", () => {
  const compiled = { agents: { engineer: { team: { name: "engineering", members: ["kai"] } }, kai: { member_of: "engineer" }, lead: {} } };
  const text = "product: x\nteams:\n  engineering:\n    template: engineering.engineer\n    members:\n      kai: { name: Kai }\n";
  const plan = (changes) => YAML.parse(planFiles(changes, { read: (p) => (p === "instance.yaml" ? text : undefined), localOf: () => undefined, teamOf: (k) => (k === "engineer" ? { team: "engineering", record: true } : k === "kai" ? { team: "engineering", record: false } : undefined), moduleHandbook: () => undefined, bundle: [] }).get("instance.yaml"));
  const out = plan([{ kind: "agent", agent: "engineer", field: "model", value: "openrouter/m1" }, { kind: "agent", agent: "kai", field: "max_parallel", value: 3 }, { kind: "agent", agent: "lead", field: "model", value: "m2" }]);
  assert.equal(out.teams.engineering.defaults.model, "openrouter/m1");
  assert.equal(out.teams.engineering.members.kai.max_parallel, 3);
  assert.equal(out.overrides.agents.lead.model, "m2");
  assert.equal(out.overrides.agents.engineer, undefined);
  const src = { compiled, catalog: [] };
  for (const bad of [{ kind: "caps", agent: "engineer", value: { day_usd: 5 } }, { kind: "agent", agent: "kai", field: "heartbeat", value: 4 }, { kind: "agent", agent: "engineer", field: "max_parallel", value: 11 }])
    assert.throws(() => checkTyped(bad, src), /isn't a change|team|can't be/);
});

test("a teammate is renamed by the one name rule, into overrides.agents.<key>.name", () => {
  const compiled = { agents: { "chief-of-staff": { name: "Aiden", teammate: { job: "Chief of staff" } }, "open-loops": { name: "Tess", teammate: { job: "Follow-up chaser" } }, "reviewer-manager": { name: "Max", teammate: { job: "PR reviewer" } }, engineer: { name: "Engineer" } } };
  const src = { compiled, catalog: [] };
  const rename = (agent, value) => ({ kind: "agent", agent, field: "name", value });
  checkTyped(rename("open-loops", "Nova"), src);
  for (const [ch, why] of [
    [rename("open-loops", "aiden"), /already an agent's name/],
    [rename("open-loops", "Engineer"), /already an agent's name/],
    [rename("open-loops", "reviewer manager"), /an agent's key/],
    [rename("engineer", "Nova"), /only a teammate is renamed/],
    [rename("open-loops", "N".repeat(25)), /1 to 24/],
  ]) assert.throws(() => checkTyped(ch, src), why);
  const out = YAML.parse(planFiles([rename("open-loops", "Nova")], { read: (p) => (p === "instance.yaml" ? "product: x\n" : undefined), localOf: () => undefined, teamOf: () => undefined, moduleHandbook: () => undefined, bundle: [] }).get("instance.yaml"));
  assert.equal(out.overrides.agents["open-loops"].name, "Nova");
});

test("a self change names its own agent as a field: missing or empty is refused before the ownership check, another agent still is", () => {
  const src = { compiled: { agents: { me: {}, other: {} } }, catalog: [], self: { key: "me", roles: [] } };
  const own = (kind, e) => e.message === `${kind}: \`agent\` is your own key`;
  const rules = (agent) => ({ kind: "rules", ...(agent === undefined ? {} : { agent }), text: "my rules" });
  const skills = (agent) => ({ kind: "skills", ...(agent === undefined ? {} : { agent }), add: ["library.one"] });
  for (const kind of ["rules", "skills"]) {
    const change = kind === "rules" ? rules : skills;
    assert.throws(() => checkTyped(change(undefined), src), (e) => own(kind, e), `${kind} without agent names the field`);
    assert.throws(() => checkTyped(change(""), src), (e) => own(kind, e), `${kind} with an empty agent names the field`);
    assert.throws(() => checkTyped(change("other"), src), /me changes only itself/, `${kind} naming another agent keeps the ownership refusal`);
  }
});

test("a module agent's rules are at most 20,000 characters, and the refusal names the limit", () => {
  const src = { compiled: { agents: { me: {} } }, catalog: [], self: { key: "me", roles: [] } };
  checkTyped({ kind: "rules", agent: "me", text: "x".repeat(20_000) }, src);
  assert.throws(() => checkTyped({ kind: "rules", agent: "me", text: "x".repeat(20_001) }, src), /text must be at most 20,000 characters, without control characters/);
});

test("a rules change is the whole file: under half the current text is refused, the current text or half passes, and no reader means no check", () => {
  const agents = { me: {}, local: { module: "acme", tier: "local" } };
  const src = (current, key = "me") => ({ compiled: { agents }, catalog: [], self: { key, roles: [] }, ...(current ? { current } : {}) });
  const file = "# Me\n\nYou help.\n";
  // A module agent's current text is its instance rules (agents/<key>.md), never the module's own handbook.
  const asked = [];
  const reader = (text) => (p) => (asked.push(p), p === "agents/me.md" ? text : p === "modules/acme/agents/local/AGENTS.md" ? text : undefined);
  const long = `${file}${"x".repeat(200)}`;
  assert.throws(() => checkTyped({ kind: "rules", agent: "me", text: "# Me\n" }, src(reader(long))), /under half your current handbook's \d+ characters: a rules change sends the whole file with the one line changed, never only the new section/);
  assert.deepEqual(asked, ["agents/me.md"]);
  checkTyped({ kind: "rules", agent: "me", text: long }, src(reader(long)));
  // Exactly half passes.
  checkTyped({ kind: "rules", agent: "me", text: long.slice(0, Math.ceil(long.length / 2)) }, src(reader(long)));
  // A local agent's whole-handbook path is its module's file, and the same rule applies.
  assert.throws(() => checkTyped({ kind: "rules", agent: "local", text: "# Local\n" }, src(reader(long), "local")), /under half your current handbook's/);
  assert.equal(asked.at(-1), "modules/acme/agents/local/AGENTS.md");
  checkTyped({ kind: "rules", agent: "local", text: long }, src(reader(long), "local"));
  // No reader (a unit caller, or another kind): nothing changes behaviour.
  checkTyped({ kind: "rules", agent: "me", text: "# Me\n" }, src(undefined));
  // A blank module-agent payload is the explicit clear of its instance rules, not a partial paste.
  checkTyped({ kind: "rules", agent: "me", text: "" }, src(reader(long)));
  checkTyped({ kind: "rules", agent: "me", text: "  \n" }, src(reader(long)));
  // A missing current file (a module agent's first rules) has no length to compare.
  checkTyped({ kind: "rules", agent: "me", text: "# Me\n" }, src(() => undefined));
});

test("a setting its module declares `entry:` takes a list of names or maps carrying that field, bounded; other lists stay plain", () => {
  const src = { compiled: { settings: {} }, catalog: [{ name: "github", enabled: true, settings: { maintainer_repos: { entry: "repo" }, ignore: {} } }] };
  checkTyped({ kind: "setting", key: "maintainer_repos", value: ["a/b", { repo: "c/d", issues: false }] }, src);
  for (const value of [[{ issues: true }], "a/b", [{ repo: 1 }], [{ repo: "a/b", deep: { x: "$no" } }]])
    assert.throws(() => checkTyped({ kind: "setting", key: "maintainer_repos", value }, src), /entry|entries|plain|a name/);
  assert.throws(() => checkTyped({ kind: "setting", key: "ignore", value: [{ repo: "a/b" }] }, src), /plain values only/);
  // Code review's per-tier reviewers are the deepest setting: the object, repos, a repo, by_tier, a tier, on_open, a reviewer, its fields.
  const review = { compiled: { settings: {} }, catalog: [{ name: "code-review", enabled: true, settings: { code_review: { type: "object" } } }] };
  const reviewer = { engine: "codex-native", model: "openai/gpt-6.2-sol", effort: "low", mandatory: true };
  checkTyped({ kind: "setting", key: "code_review", value: { repos: [{ repo: "acme/app", by_tier: { standard: { on_open: [reviewer], on_push: [reviewer], push_rounds: 1 } } }] } }, review);
});

test("a number is refused outside its declared range here, as compile refuses it: 0 above a strict min, a fraction of a whole count", () => {
  const src = { compiled: { settings: {} }, catalog: [{ name: "kernel", enabled: true, settings: { spend_day_usd: { min: 0, max: 100_000, exclusiveMin: true }, computers_max: { min: 1, max: 64, whole: true } } }] };
  checkTyped({ kind: "setting", key: "spend_day_usd", value: 25 }, src);
  checkTyped({ kind: "setting", key: "computers_max", value: 8 }, src);
  assert.throws(() => checkTyped({ kind: "setting", key: "spend_day_usd", value: 0 }, src), /above 0/);
  assert.throws(() => checkTyped({ kind: "setting", key: "spend_day_usd", value: 100_001 }, src), /at most 100,000/);
  assert.throws(() => checkTyped({ kind: "setting", key: "computers_max", value: 1.5 }, src), /whole number/);
  assert.throws(() => checkTyped({ kind: "setting", key: "computers_max", value: 0 }, src), /1 to 64/);
  // A declared number sent as text is refused here as not a number, never skipped: compile would fail the apply otherwise.
  assert.throws(() => checkTyped({ kind: "setting", key: "computers_max", value: "8" }, src), /must be a number/);
  assert.throws(() => checkTyped({ kind: "setting", key: "spend_day_usd", value: "25" }, src), /must be a number/);
});

test("an agent writes a structured setting its module names its role a writer of, on its own task, and nothing else", async () => {
  const { apply, filed, at } = setup();
  const manager = { agent: "a1", key: "reviewer-manager", name: "Reviewer Manager", roles: ["reviewer-manager"], kind: "run", task: OTHER };
  const value = { repos: [{ repo: "acme/payments", on_open: "deep" }], day_usd: 100 };
  // Only the module's own agents, and only the module's own settings (a writers list elsewhere doesn't open it to this module).
  await assert.rejects(apply.asAgent(manager, OTHER, [{ kind: "setting", key: "code_review", value }], "engineering"), /only for agents holding a role/);
  await assert.rejects(apply.asAgent({ ...manager, key: "lead", roles: [] }, OTHER, [{ kind: "setting", key: "code_review", value }], "code-review"), /only for agents holding a role/);
  // An agent of another module holding a role the setting names a writer may file it (the Maintainer changing ship's settings).
  await apply.asAgent({ ...manager, key: "lead" }, OTHER, [{ kind: "setting", key: "code_review", value }], "code-review");
  await assert.rejects(apply.asAgent({ ...manager, key: "lead" }, OTHER, [{ kind: "module", name: "slack", on: false }], "code-review"), /only for agents holding a role/);
  await assert.rejects(apply.asAgent(manager, OTHER, [{ kind: "setting", key: "github_fleet_org", value: "acme" }], "code-review"), /only for agents holding a role/);
  await assert.rejects(apply.asAgent({ ...manager, roles: [] }, OTHER, [{ kind: "setting", key: "code_review", value }], "code-review"), /only for agents holding a role/);
  await assert.rejects(apply.asAgent(manager, OTHER, [{ kind: "setting", key: "timezone", value: "UTC" }], "code-review"), /only for agents holding a role/);
  await assert.rejects(apply.asAgent(manager, OTHER, [{ kind: "module", name: "slack", on: false }], "code-review"), /only for agents holding a role/);
  await assert.rejects(apply.asAgent(manager, OTHER, [{ kind: "setting", key: "code_review", value: { repos: [{ repo: "${SECRET}" }] } }], "code-review"), /no control characters or \$/);
  const r = await apply.asAgent(manager, OTHER, [{ kind: "setting", key: "code_review", value }], "code-review");
  assert.deepEqual(at(r.sha).settings.code_review, value);
  assert.deepEqual([filed.at(-1).by, filed.at(-1).owner], ["reviewer-manager", undefined], "an agent's change is tiered and reviewed, never the owner's");
  assert.match(filed.at(-1).args.branch, /^settings\/wor-6-/);
});

test("a standing decision lands in the profile as it is now: added under its heading (made when missing), or replacing the line it supersedes", async () => {
  const { withDecision } = await import("../src/settings-change.ts");
  const base = "# How the owner works\n\n- Short answers.\n";
  const one = withDecision(base, "No shadow mode (2026-11-23, WOR-1)");
  assert.equal(one, "# How the owner works\n\n- Short answers.\n\n## Owner decisions\n\n- No shadow mode (2026-11-23, WOR-1)\n");
  // A second one, filed from a stale copy, still keeps the first: it is written into the profile as it is.
  const two = withDecision(one, "Steward owns operations (2026-11-23, WOR-2)");
  assert.match(two, /- No shadow mode[^]*\n- Steward owns operations/);
  assert.equal(withDecision(two, "Shadow mode for a week (2026-11-24, WOR-3)", "No shadow mode (2026-11-23, WOR-1)").includes("No shadow mode"), false);
  assert.throws(() => withDecision(two, "x", "a line that isn't there"), /isn't under "Owner decisions"/);
  assert.throws(() => withDecision(two, "x", "Short answers."), /isn't under "Owner decisions"/, "the same words outside the section are other guidance");
  assert.throws(() => withDecision(`${two}${"- filler line of owner style\n".repeat(200)}`, "One more"), /over 4096 bytes/);
});

test("a duplicate owner decision without `replaces` is refused, naming the existing line; distinct ones still append", async () => {
  const { withDecision } = await import("../src/settings-change.ts");
  const base = "# How the owner works\n\n## Owner decisions\n\n- No shadow mode (2026-11-23, WOR-1)\n- Steward owns operations (2026-11-23, WOR-2)\n";
  // The same decision, exactly or varied in case, spacing and punctuation, is refused and the error names the existing line.
  for (const dup of [
    "No shadow mode (2026-11-23, WOR-1)",
    "- no  SHADOW mode (2026-11-23, WOR-1)",
    "No shadow mode! (2026-11-23, WOR-1)",
    "No shadow mode",
  ]) assert.throws(() => withDecision(base, dup), /already under "Owner decisions" as `- No shadow mode \(2026-11-23, WOR-1\)`[^]*`replaces`/, dup);
  assert.throws(() => withDecision(base, "Steward owns operations (2026-11-23, WOR-2)"), /as `- Steward owns operations/);
  // A narrowing word makes a distinct decision.
  const recipients = "# How\n\n## Owner decisions\n\n- Send incident reports to the owner (2026-11-23, WOR-1)\n";
  assert.match(withDecision(recipients, "Send incident reports to just the owner (2026-11-23, WOR-1)"), /- Send incident reports to just the owner/);
  // Punctuation inside a word is meaningful: two addresses that differ by "+" vs "." are distinct recipients.
  const address = "# How\n\n## Owner decisions\n\n- Send security alerts to ops+security@example.com (2026-11-23, WOR-1)\n";
  assert.match(withDecision(address, "Send security alerts to ops.security@example.com (2026-11-23, WOR-1)"), /- Send security alerts to ops\.security@example\.com/);
  // Only a complete (date, ticket) tag is a tag: a parenthetical that names a subject is part of the decision.
  const region = "# How\n\n## Owner decisions\n\n- Encrypt backups (EU-1)\n";
  assert.match(withDecision(region, "Encrypt backups (US-1)"), /- Encrypt backups \(US-1\)/);
  // A decision that shares most of its words but adds a distinct rule is a new decision, and still lands.
  const shared = "# How\n\n## Owner decisions\n\n- Keep alerts in email for routine updates (2026-11-23, WOR-1)\n";
  assert.match(withDecision(shared, "Keep alerts in email for security incidents (2026-11-23, WOR-1)"), /- Keep alerts in email for security incidents/);
  // An empty "Owner decisions" section still takes its first decision.
  assert.equal(withDecision("# How\n\n## Owner decisions\n", "No shadow mode (2026-11-23, WOR-1)"), "# How\n\n## Owner decisions\n\n- No shadow mode (2026-11-23, WOR-1)\n");
  // Two genuinely different decisions both land; a same-tag line with different wording is not the same decision.
  const grown = withDecision(base, "Answer briefly in the owner's timezone (2026-11-24, WOR-3)");
  assert.match(grown, /- No shadow mode \(2026-11-23, WOR-1\)\n- Steward owns operations \(2026-11-23, WOR-2\)\n- Answer briefly/);
  // `replaces` still replaces the line it names, and its own line is not refused as a duplicate of itself.
  const replaced = withDecision(grown, "Shadow mode for a week (2026-11-24, WOR-4)", "No shadow mode (2026-11-23, WOR-1)");
  assert.equal(replaced.includes("No shadow mode (2026-11-23, WOR-1)"), false);
  assert.match(replaced, /- Shadow mode for a week \(2026-11-24, WOR-4\)/);
  // The same wording under a different tag is the same decision (the reported duplicate), so it is refused too.
  assert.throws(() => withDecision(grown, "No shadow mode (2026-11-25, WOR-5)"), /as `- No shadow mode \(2026-11-23, WOR-1\)`/);
  // A genuinely different decision sharing that tag still lands.
  assert.match(withDecision(grown, "Answer in the owner's timezone (2026-11-23, WOR-1)"), /- Answer in the owner's timezone \(2026-11-23, WOR-1\)/);
});

test("a module installs by name@marketplace; the same bare name from another source is refused", () => {
  const catalog = [{ name: "twin", marketplace: "acme", enabled: false, chosen: false, browse: true }, { name: "notes", marketplace: "aidenhq", enabled: false, chosen: false }];
  checkTyped({ kind: "module", name: "twin@acme", on: true }, { compiled: {}, catalog });
  assert.throws(() => checkTyped({ kind: "module", name: "twin", on: true }, { compiled: {}, catalog }), /say twin@acme/);
  const out = YAML.parse(planFiles([{ kind: "module", name: "twin@acme", on: true }], { read: () => "product: x\nmodules:\n  - notes\n", localOf: () => undefined, teamOf: () => undefined, moduleHandbook: () => undefined, bundle: [] }).get("instance.yaml"));
  assert.deepEqual(out.modules, ["notes", "twin@acme"]);
  // twin already runs from another marketplace: one module per name.
  const taken = [...catalog, { name: "twin", marketplace: "other", enabled: true, chosen: true }];
  assert.throws(() => checkTyped({ kind: "module", name: "twin@acme", on: true }, { compiled: {}, catalog: taken }), /already installed from other/);
});

test("a leftover apps.yaml moves into modules: one reviewed apply on the kernel's task, written by the code host; nothing again once filed", async () => {
  const { bare, apply, filed } = setup();
  const w = join(mkdtempSync(join(tmpdir(), "apps-move-")), "w");
  git(tmpdir(), "clone", "-q", bare, w);
  writeFileSync(join(w, "apps.yaml"), "apps:\n  - { name: notes, repo: acme-agents/notes, owner: app-maintainer, description: Notes., port: 8081, panel: Notes }\n");
  git(w, "add", "-A"), git(w, "commit", "-qm", "an app"), git(w, "push", "-q", "origin", "HEAD:main");
  const tasks = [];
  const task = async (t) => (tasks.push(t), { id: "task-apps-move" });
  const prior = () => filed.map((f) => ({ state: "review", branch: f.args.branch }));
  const r = await apply.moveApps({ task, filed: prior });
  assert.equal(tasks[0].source.startsWith("kernel:apps-move:"), true);
  assert.equal(filed.length, 1);
  assert.equal(filed[0].task, "task-apps-move");
  const sha = filed[0].args.sha;
  assert.deepEqual(git(bare, "diff", "--name-only", "main", sha).split("\n").sort(), ["apps.yaml", "instance.yaml", "modules/notes/module.yaml"]);
  assert.equal(YAML.parse(git(bare, "show", `${sha}:modules/notes/module.yaml`)).apps[0].port, 8081);
  assert.deepEqual(YAML.parse(git(bare, "show", `${sha}:instance.yaml`)).apps, { notes: { panel: "Notes" } });
  assert.ok(r);
  assert.equal(await apply.moveApps({ task, filed: prior }), undefined);
  assert.equal(filed.length, 1);
  // Failed on this same main: not again. Failed because main moved on: filed again on the new main.
  assert.equal(await apply.moveApps({ task, filed: () => [{ state: "failed", branch: filed[0].args.branch }] }), undefined);
  git(w, "commit", "-q", "--allow-empty", "-m", "an owner's push"), git(w, "push", "-q", "origin", "HEAD:main");
  assert.ok(await apply.moveApps({ task, filed: () => [{ state: "failed", branch: filed[0].args.branch }] }));
  assert.equal(filed.length, 2);
  assert.notEqual(filed[1].args.branch, filed[0].args.branch);
});

test("a local module's feedback_to converts in the same reviewed apply: the field goes, the named agent's app.feedback routine comes", async () => {
  const { bare, apply, filed, config } = setup();
  const w = join(mkdtempSync(join(tmpdir(), "feedback-to-")), "w");
  git(tmpdir(), "clone", "-q", bare, w);
  mkdirSync(join(w, "modules", "tracker"), { recursive: true });
  writeFileSync(join(w, "modules", "tracker", "module.yaml"), "name: tracker\ndescription: Tracker.\n# its agents\nagents:\n  feedback:\n    name: Feedback\n    connections:\n      apps: [ app_view ]\napps:\n  - name: tracker\n    owner: app-maintainer\n    feedback_to: feedback\n    port: 8080\n");
  git(w, "add", "-A"), git(w, "commit", "-qm", "a module"), git(w, "push", "-q", "origin", "HEAD:main");
  const catalog = JSON.parse(readFileSync(join(config, "modules.json"), "utf8"));
  writeFileSync(join(config, "modules.json"), JSON.stringify([...catalog, { name: "tracker", tier: "local", enabled: true, chosen: true }]));
  assert.ok(await apply.moveApps({ task: async () => ({ id: "task-apps-move" }), filed: () => [] }));
  const sha = filed[0].args.sha;
  assert.deepEqual(git(bare, "diff", "--name-only", "main", sha).split("\n"), ["modules/tracker/module.yaml"]);
  const text = git(bare, "show", `${sha}:modules/tracker/module.yaml`);
  assert.match(text, /# its agents/);
  const m = YAML.parse(text);
  assert.equal(m.apps[0].feedback_to, undefined);
  assert.deepEqual([m.routines["app-feedback-tracker"].agent, m.routines["app-feedback-tracker"].event], ["feedback", { connection: "apps", resource: "tracker", kind: "app.feedback" }]);
  assert.deepEqual(m.agents.feedback.connections.apps, ["app_view", "app_status", "app_requests", "app_request_reply"]);
});

test("the owner's every-agent skill list: checked against the compiled skills, written to overrides.all.skills.add, emptied away", () => {
  const src = { compiled: { agents: {}, skills: { "library.brand": {} } }, catalog: [] };
  checkTyped({ kind: "all_skills", add: ["library.brand"] }, src);
  assert.throws(() => checkTyped({ kind: "all_skills", add: ["library.nope"] }, src), /there is no skill library\.nope/);
  const plan = (changes, text) => planFiles(changes, { read: (p) => (p === "instance.yaml" ? text : undefined), localOf: () => undefined, teamOf: () => undefined, moduleHandbook: () => undefined, bundle: [] }).get("instance.yaml");
  const on = plan([{ kind: "all_skills", add: ["library.brand"] }], "product: x\n");
  assert.deepEqual(YAML.parse(on).overrides, { all: { skills: { add: ["library.brand"] } } });
  assert.deepEqual(YAML.parse(plan([{ kind: "all_skills", remove: ["library.brand"] }], on)), { product: "x" });
  // The first save on an instance whose overrides section is empty.
  assert.deepEqual(YAML.parse(plan([{ kind: "all_skills", add: ["library.brand"] }], "product: x\noverrides:\n  all:\n    skills:\n")).overrides.all.skills.add, ["library.brand"]);
});

test("the chief of staff's change_settings asks the module's own validate hook, as the board's save does", async () => {
  const { apply, filed } = setup();
  const aiden = { agent: "a0", key: "chief-of-staff", name: "Aiden", roles: ["kernel.fleet-admin"], kind: "run", task: OTHER };
  const tz = (value) => [{ kind: "setting", key: "timezone", value }];
  await assert.rejects(apply.asAgent(aiden, OTHER, tz("Mars/Base"), "tasks", { tool: "change_settings" }), /timezone: no such timezone/);
  await assert.rejects(apply.asAgent({ ...aiden, roles: [] }, OTHER, tz("Asia/Dubai"), "tasks", { tool: "change_settings" }), /chief of staff's/);
  await apply.asAgent(aiden, OTHER, tz("Asia/Dubai"), "tasks", { tool: "change_settings", why: "the owner asked" });
  assert.deepEqual([filed.at(-1).by, filed.at(-1).owner], ["chief-of-staff", undefined]);
});

test("an agent's effort is one its engine takes, by the one rule the board uses", () => {
  const src = { compiled: { agents: { lead: { engine: "codex" }, rhea: { engine: "claude" }, session: { engine: "opencode" }, plain: {} } }, catalog: [] };
  const effort = (agent, value) => ({ kind: "agent", agent, field: "reasoning_effort", value });
  checkTyped(effort("lead", "xhigh"), src);
  checkTyped(effort("rhea", "max"), src);
  assert.throws(() => checkTyped(effort("lead", "max"), src), /effort is one of low, medium, high, xhigh/);
  assert.throws(() => checkTyped(effort("plain", "max"), src), /effort is one of low, medium, high, xhigh/);
  // opencode's efforts are its model's variants: no fixed list to hold them to.
  checkTyped(effort("session", "max"), src);
});

test("a module change is judged against instance.yaml at main: a listed module the last apply left off is named, not \"already on\"", async () => {
  const { apply, config } = setup();
  // INSTANCE lists chief-of-staff, slack and glean in modules:; the compiled catalog (config/modules.json) has them on. A module
  // instance.yaml lists while the catalog has it off is the half-landed state: the config text is identical, so a turn-on would
  // write nothing. Both routes answer the same way, naming the state, rather than "already on" (which reads as running).
  writeFileSync(join(config, "modules.json"), JSON.stringify([{ name: "slack", enabled: false, chosen: true, marketplace: "aidenhq" }, { name: "kernel", enabled: true }]));
  await assert.rejects(apply(TASK, [{ kind: "module", name: "slack", on: true }]), (e: any) => e.status === 422 && /slack is already listed in instance\.yaml modules:/.test(e.message) && !/already on/.test(e.message));
});

test("instance.yaml's mapped module entry ({id, sha}) is matched by its bare name, whichever YAML node it was read as", () => {
  // A third-party listing is a map. Judged from the plain object `YAML.parse` gives (not the document node planFiles sees), it must
  // still name `notes`, so the half-landed state is named and a turn-off is not refused as "already off".
  const src = { compiled: { agents: {} }, catalog: [{ name: "notes", marketplace: "acme", enabled: false }] };
  checkTyped({ kind: "module", name: "notes@acme", on: true }, { ...src, listed: () => true, writes: true });
  assert.throws(() => checkTyped({ kind: "module", name: "notes@acme", on: true }, { ...src, listed: () => true }), /notes is already listed in instance\.yaml modules:/);
  // Off: the listing is what makes it "on" to the config, so a turn-off is not "already off": it passes to be written.
  checkTyped({ kind: "module", name: "notes@acme", on: false }, { ...src, listed: () => true });
});

test("an official listing does not answer for a third-party module of the same name", () => {
  // instance.yaml lists the official `notes` (no @ suffix). `notes@acme` is a different module: it is not listed, so a turn-on is
  // not refused as the stranded state, and a turn-off is not a real edit of this instance.yaml (it is already off).
  const text = "modules:\n  - notes\n";
  assert.equal(listsModule(text, "notes"), true);
  assert.equal(listsModule(text, "notes", "acme"), false);
  assert.equal(listsModule("modules:\n  - notes@acme\n", "notes"), false);
  const src = { compiled: { agents: {} }, catalog: [{ name: "notes", marketplace: "acme", enabled: false }] };
  const listed = (bare: string, mkt?: string) => listsModule(text, bare, mkt);
  checkTyped({ kind: "module", name: "notes@acme", on: true }, { ...src, listed });
  assert.throws(() => checkTyped({ kind: "module", name: "notes@acme", on: false }, { ...src, catalog: [{ name: "notes", marketplace: "acme", enabled: true }], listed }), /already off/);
});

test("a third-party module is matched with its marketplace: another marketplace's listing of the same name is not this module's", () => {
  // notes@acme is listed; notes@other is a different module, so turning its off is not an edit of this instance.yaml.
  const src = { compiled: { agents: {} }, catalog: [{ name: "notes", marketplace: "acme", enabled: true }, { name: "notes", marketplace: "other", enabled: true }] };
  const listed = (bare: string, mkt?: string) => bare === "notes" && mkt === "acme";
  assert.throws(() => checkTyped({ kind: "module", name: "notes@other", on: false }, { ...src, listed }), /already off/);
  checkTyped({ kind: "module", name: "notes@acme", on: false }, { ...src, listed });
});

test("a stranded module beside another module turned off is written too: the listing change is the real write", async () => {
  const { apply, config, at } = setup();
  writeFileSync(join(config, "modules.json"), JSON.stringify([{ name: "kernel", enabled: true, chosen: false, settings: { timezone: {} } }, { name: "slack", enabled: false, chosen: true, marketplace: "aidenhq" }, { name: "glean", enabled: true, chosen: true }]));
  // Slack stays listed (the stranded one); glean is turned off, which is a real edit to instance.yaml. Both go in one commit.
  const r = await apply(TASK, [{ kind: "module", name: "slack", on: true }, { kind: "module", name: "glean", on: false }]);
  const after = at(r.sha);
  assert.deepEqual(after.modules, ["chief-of-staff", "slack"]);
  assert.deepEqual(after.modules_removed, ["glean"]);
});

test("a stranded module in a batch with another real change is written, not refused: the batch commits and the apply starts it", async () => {
  const { apply, config, at } = setup();
  // instance.yaml lists slack; the catalog has it off (a half-landed apply). Beside it, a real setting change makes the commit.
  writeFileSync(join(config, "modules.json"), JSON.stringify([{ name: "kernel", enabled: true, chosen: false, settings: { timezone: {} } }, { name: "slack", enabled: false, chosen: true, marketplace: "aidenhq" }]));
  const r = await apply(TASK, [{ kind: "module", name: "slack", on: true }, { kind: "setting", key: "timezone", value: "Asia/Dubai" }]);
  const after = at(r.sha);
  assert.deepEqual(after.modules, ["chief-of-staff", "slack", "glean"]);
  assert.equal(after.settings.timezone, "Asia/Dubai");
});

test("a connection_tools change files the kernel's row write as its own record, at the tool class's tier; the owner's dialog path refuses it", async () => {
  const { apply, filed, bare } = setup();
  const aiden = { agent: "a0", key: "chief-of-staff", name: "Aiden", roles: ["kernel.fleet-admin"], kind: "run", task: OTHER };
  // What listed-connections.ts's prepareSwitch/card/tier answer for a read switch and for a destructive one: the settings-change
  // file path passes them straight through, and the record is on the kernel's row, never an instance apply.
  const switchConn = {
    check: (b) => { const t = b.tools_on?.[0] ?? "search", read = t === "search"; return { kind: "connection.tools", name: "acme", base: 1, tools_on: [t], tools_off: [], add: [{ name: t, class: read ? "read" : "destructive" }] }; },
    card: (a) => ({ sentence: `Switch ${a.name}'s tools.`, changes: "...", reads: "Nothing.", cost: "No model cost.", details: `${a.tools_on[0]} (${a.add[0].class}): on` }),
    tier: (a) => (a.add[0].class === "read" ? { tier: 1, rule: "settings", reason: "read tools: the usual settings review" } : { tier: 1, rule: "connection-destructive", reason: "destructive tools: the tier their call has on this connection, here the AI reviewer's" }),
  };
  const host = localApply({ bare, instanceRepo: "local/acme-instance" });
  const fileTools = [];
  const mine = createSettingsChanges({
    product: join(bare, ".."), configDir: join(bare, "..", "config"), instanceRepo: () => "local/acme-instance", main: checkoutMain(join(bare, "..", "checkout")),
    task: async () => ({ identifier: "WOR-5", status: "todo", createdByUserId: "owner-user", labels: [{ name: "settings-change" }] }),
    owner: async () => "owner-user", filed: () => false, write: (w) => host.write(w),
    file: async () => ({ id: "k-unused", tier: 1, state: "review" }),
    // As writes.fileKernel does: the kind's planner prepares the raw typed change (listed-connections.ts prepareSwitch), then the
    // card and tier read the prepared switch.
    switchConn, fileTools: async (args, task, requester) => (fileTools.push({ args, task, by: requester.key }), { id: "k-row", tier: switchConn.tier(switchConn.check(args)).tier, state: "review" }),
    credentialAccount: async () => "acct-1",
  });
  const main = git(bare, "rev-parse", "main");
  const read = await mine.asAgent(aiden, OTHER, [{ kind: "connection_tools", name: "acme", tools_on: ["search"] }], "tasks", { tool: "change_settings" });
  assert.deepEqual([read.record, read.tier, read.state, read.sha], ["k-row", 1, "review", ""]);
  assert.deepEqual(fileTools.at(-1), { args: { kind: "connection_tools", name: "acme", tools_on: ["search"] }, task: OTHER, by: "chief-of-staff" }, "the typed change is filed raw; the kind's planner prepares it");
  assert.equal(git(bare, "rev-parse", "main"), main, "the switch writes no instance commit");
  assert.equal(filed.length, 0, "and files no kernel.apply");
  const wipe = await mine.asAgent(aiden, OTHER, [{ kind: "connection_tools", name: "acme", tools_on: ["wipe"] }], "tasks", { tool: "change_settings" });
  assert.deepEqual([wipe.tier, fileTools.at(-1).args.tools_on], [1, ["wipe"]], "a destructive tool takes its class's tier on the connection, here the reviewer's");
  assert.equal(fileTools.at(-1).args.kind, "connection_tools", "and it is still the raw typed change");
  // One switch per batch.
  await assert.rejects(mine.asAgent(aiden, OTHER, [{ kind: "connection_tools", name: "acme", all_read: true }, { kind: "setting", key: "timezone", value: "UTC" }], "tasks", { tool: "change_settings" }), /one change on its own/);
  // A stray field is refused: `add` (a tool's class) is the kernel's to compute, never the agent's.
  await assert.rejects(mine.asAgent(aiden, OTHER, [{ kind: "connection_tools", name: "acme", tools_on: ["search"], add: [{ name: "search", class: "read" }] }], "tasks", { tool: "change_settings" }), /isn't a change|only|field/);
  // The owner's Connections dialog is the other path: it never takes this kind.
  await assert.rejects(mine(OTHER, [{ kind: "connection_tools", name: "acme", all_read: true }], { board: "ahqu_owner" }), /owner switches a connection's tools in Connections/);
});
test("an agent's title and description are checked by the one routing-text rule and written where that agent's fields live", () => {
  const compiled = { agents: { lead: { name: "Lead" }, engineer: { name: "Engineer", team: { name: "engineering", members: ["kai"] } }, kai: { name: "Kai", member_of: "engineer" } } };
  const src = { compiled, catalog: [] };
  const text = (agent, field, value) => ({ kind: "agent", agent, field, value });
  checkTyped(text("lead", "title", "Fixes the product's code."), src);
  checkTyped(text("lead", "description", "  Reviews and fixes the product's code.  "), src);
  for (const [ch, why] of [
    [text("lead", "description", ""), /non-empty text/],
    [text("lead", "title", "   "), /non-empty text/],
    [text("lead", "description", "one\ntwo"), /one line/],
    [text("lead", "title", "x".repeat(121)), /at most 120 characters/],
    [text("lead", "description", "x".repeat(1001)), /at most 1,000 characters/],
  ]) assert.throws(() => checkTyped(ch, src), why, `${ch.field} ${String(ch.value).slice(0, 12)}`);
  const plan = (changes) => YAML.parse(planFiles(changes, { read: (p) => (p === "instance.yaml" ? "product: x\n" : undefined), localOf: () => undefined, teamOf: (k) => (k === "engineer" ? { team: "engineering", record: true } : k === "kai" ? { team: "engineering", record: false } : undefined), moduleHandbook: () => undefined, bundle: [] }).get("instance.yaml"));
  const own = plan([text("lead", "title", "  Fixes it.  ")]);
  assert.equal(own.overrides.agents.lead.title, "Fixes it.", "trimmed into overrides.agents.<key>.title");
  const team = plan([text("engineer", "description", "Runs the team's code work."), text("kai", "title", "Kai the fixer.")]);
  assert.deepEqual([team.teams.engineering.defaults.description, team.teams.engineering.members.kai.title, team.overrides], ["Runs the team's code work.", "Kai the fixer.", undefined]);
});
