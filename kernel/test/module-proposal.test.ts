// propose_module (owner MCP): the owner's own Claude proposes a local module. Refusals come before any branch is written; the same
// content is the same card; changed content closes the module's open card and files a new one; and the module lands through the
// real kernel.apply planner and the code host's land, compiling on main afterwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { checkoutMain, checkoutTree, compileTree, createSettingsChanges } from "../src/settings-change.ts";
import { checkProposal } from "../src/module-proposal.ts";
import { testGit as git } from "./git.ts";
import { product, REPO, rig } from "./self-change-rig.ts";

const j = (...p: string[]) => p.join("");
const MODULE = (name: string, extra = "") => YAML.stringify({ name, description: "A tiny tracker.", agents: { [`${name}-agent`]: { name: "Tracker", description: "Keeps the tracker.", reports_to: "chief-of-staff", model: "~deepseek/deepseek-flash-latest", skills: ["tasks.delegate-work"] } } }) + extra;
const files = (name: string, text = "You keep the tracker.\n") => ({ "module.yaml": MODULE(name), [`agents/${name}-agent/AGENTS.md`]: `# Tracker\n\n${text}` });

const published: { args: any; task: string }[] = [];
const appHeads: Record<string, string | undefined> = {};
async function setup(t: any) {
  const r = await rig(t);
  const main = checkoutMain(r.checkout);
  const base = () => git(r.bare, "rev-parse", "refs/heads/main");
  const sc = createSettingsChanges({
    product, configDir: r.dir, instanceRepo: () => REPO, main, tree: checkoutTree(r.checkout),
    task: async (id) => ({ id, identifier: "WOR-9", createdByUserId: "owner-user", labels: [{ name: "settings-change" }], status: "todo" }), owner: async () => "owner-user", filed: () => false,
    write: (w) => r.host.write(w), file: (args, task, requester, owner) => r.k.writes.fileKernel("kernel.apply", { args, task, requester: requester ?? { agent: "", key: "", name: "settings", roles: [], kind: "settings" }, ...(owner ? { owner } : {}) }),
    credentialAccount: async () => "acct-1",
    appRepo: { head: async (r: string) => appHeads[r], files: async () => ({ head: "", files: [] }), file: async () => ({ head: "", path: "", text: "" }) } as any,
    publishApp: async (args, task) => (published.push({ args, task }), { id: "k-00000000000000bb", tier: 1, state: "review" }),
    proposals: {
      list: () => r.k.records.list(["review", "owner", "approved", "claimed", "done", "failed", "rejected", "stale", "cancelled", "unknown"], 200, { kinds: ["kernel.apply"] }).map((x: any) => ({ id: x.id, branch: x.args.branch, state: x.state, tier: x.tier, sha: x.args.sha })),
      close: (id, text) => r.k.records.close(id, "cancelled", text),
    },
  });
  const propose = (name: string, f: Record<string, string>, plan = "One page.", at?: string, app_files?: Record<string, string>, app?: { app_base?: string; app_delete?: string[] }) => sc.proposeModule("00000000-0000-4000-8000-000000000a01", { name, base: at ?? base(), files: f, plan, ...(app_files ? { app_files } : {}), ...app }, { board: "s" });
  const branches = () => git(r.bare, "for-each-ref", "--format=%(refname:short)", "refs/heads/module/").split("\n").filter(Boolean);
  return { ...r, sc, propose, branches, base };
}

test("a proposal outside the module's folder, hidden, binary or holding a secret is refused before anything is written", async (t) => {
  const { propose, branches } = await setup(t);
  const ok = files("acme-tracker");
  for (const [bad, why] of [
    [{ ...ok, "../instance.yaml": "x\n" }, /not a file of a module/],
    [{ ...ok, "/etc/passwd": "x\n" }, /not a file of a module/],
    [{ ...ok, ".env": "x\n" }, /not a file of a module/],
    [{ ...ok, "node_modules/x/index.js": "x\n" }, /not a file of a module/],
    [{ ...ok, "bin.dat": "a\0b" }, /text only/],
    [{ ...ok, "PLAN.md": "mine\n" }, /written by the kernel/],
    [{ ...ok, "src/key.ts": `const k = "${j("sk-", "proj-abcdefghijklmnopqrstuvwxyz0123456789")}";\n` }, /credential/],
    [{ "agents/a/AGENTS.md": "x\n" }, /module\.yaml/],
    [{ ...ok, "module.yaml": MODULE("other") }, /module\.yaml's name/],
  ] as [Record<string, string>, RegExp][]) await assert.rejects(propose("acme-tracker", bad), why);
  await assert.rejects(propose("acme-tracker", ok, `The key is ${j("sk-", "proj-abcdefghijklmnopqrstuvwxyz0123456789")}`), /plan: holds what looks like a credential/);
  await assert.rejects(propose("Bad Name", ok), /name:/);
  await assert.rejects(propose("acme-tracker", ok, "One page.", "0".repeat(40)), /main is/);
  assert.throws(() => checkProposal({ name: "x", base: "0".repeat(40), files: { "module.yaml": "name: x\n" }, plan: "" }), /plan/);
  assert.deepEqual(branches(), [], "no branch was written");
});

test("an official module's name and a module that doesn't compile are refused", async (t) => {
  const { propose, branches } = await setup(t);
  await assert.rejects(propose("chief-of-staff", files("chief-of-staff")), /official module/);
  await assert.rejects(propose("acme-tracker", { ...files("acme-tracker"), "module.yaml": MODULE("acme-tracker", "routines:\n  r: { agent: nobody, title: t, description: d }\n") }), /doesn't compile/);
  assert.deepEqual(branches(), []);
});

test("the module lands through kernel.apply; the same content is the same card; changed content closes the old card", async (t) => {
  const { propose, host, k, bare, checkout, dir, base } = await setup(t);
  const first = (await propose("acme-tracker", files("acme-tracker"))) as any;
  assert.deepEqual([first.tier, first.state], [1, "review"], "a local module is the AI reviewer's card");
  const rec = k.records.get(first.record);
  assert.equal(rec.args.repo, REPO);
  assert.ok(rec.args.files.includes("modules/acme-tracker/module.yaml") && rec.args.files.includes("modules/acme-tracker/PLAN.md"), JSON.stringify(rec.args.files));
  assert.equal(git(bare, "show", `${first.sha}:modules/acme-tracker/PLAN.md`), "One page.");

  // A retry with the same content: the same card, no second branch or record.
  const again = (await propose("acme-tracker", files("acme-tracker"))) as any;
  assert.deepEqual([again.record, again.existing], [first.record, true]);
  assert.equal(k.records.list(["review"], 50, { kinds: ["kernel.apply"] }).length, 1);

  // Changed content: a new card, and the old one is closed.
  const second = (await propose("acme-tracker", files("acme-tracker", "You keep the tracker and say so.\n"))) as any;
  assert.notEqual(second.record, first.record);
  assert.equal(k.records.get(first.record).state, "cancelled");
  assert.equal(k.records.get(second.record).state, "review");

  // It lands as the code host lands any apply, and main then compiles to the module's agent.
  assert.deepEqual(await host.land({ repo: REPO, branch: second.branch ?? k.records.get(second.record).args.branch, sha: second.sha, official: { from: null, to: null } }), { landed: second.sha });
  assert.equal(base(), second.sha);
  git(dir, "clone", "-q", bare, `${dir}/landed`);
  const compiled = compileTree(product, `${dir}/landed`);
  assert.equal(compiled.paperclip.agents["acme-tracker-agent"].module, "acme-tracker");
  assert.match(readFileSync(`${dir}/landed/modules/acme-tracker/agents/acme-tracker-agent/AGENTS.md`, "utf8"), /and say so/);

  // Proposing it again on the new main replaces the module's files: one the proposal leaves out is removed.
  const third = (await propose("acme-tracker", { "module.yaml": MODULE("acme-tracker").replace("A tiny tracker.", "A tracker."), "agents/acme-tracker-agent/AGENTS.md": "# Tracker\n\nShort.\n" })) as any;
  assert.ok(k.records.get(third.record).args.files.includes("modules/acme-tracker/module.yaml"));
  void checkout;
});

test("an app's code goes to its own repo as a publish_app write, and the module card holds only the module", async (t) => {
  const { propose, branches } = await setup(t);
  const withRepo = { ...files("acme-app"), "module.yaml": MODULE("acme-app", "apps:\n  - { name: acme-app, own_repo: acme-agents/acme-app, owner: acme-app-agent }\n") };
  const code = { "server.mjs": "// serve\n", "src/App.tsx": "export const App = 1;\n", ".oxlintrc.json": "{}\n" };
  published.length = 0;
  await assert.rejects(propose("acme-app", files("acme-app"), "p", undefined, code), /own_repo/);
  await assert.rejects(propose("acme-app", withRepo, "p", undefined, { ".git/config": "x\n" }), /not a file path/);
  await assert.rejects(propose("acme-app", withRepo, "p", undefined, { ".env": "A=1\n" }), /secrets/);
  assert.deepEqual(published, [], "a refused proposal files no app write");
  const r = (await propose("acme-app", withRepo, "p", undefined, code)) as any;
  assert.equal(r.app.record, "k-00000000000000bb");
  assert.equal(published[0]!.args.repo, "acme-agents/acme-app");
  assert.match(published[0]!.args.branch, /^build\/[0-9a-f]{12}$/);
  assert.deepEqual(published[0]!.args.files.map((f: any) => f.path).sort(), [".oxlintrc.json", "server.mjs", "src/App.tsx"]);
  assert.equal(published[0]!.args.base, undefined, "a new repository has no base");

  // An existing repository is a change set against the head the proposer read.
  appHeads["acme-agents/acme-app"] = "a".repeat(40);
  const plan2 = "Second plan.";
  await assert.rejects(propose("acme-app", withRepo, plan2, undefined, code), /app_base wasn't sent/);
  await assert.rejects(propose("acme-app", withRepo, plan2, undefined, code, { app_base: "b".repeat(40) }), /is at a{40}, not b{40}/);
  const ch = (await propose("acme-app", withRepo, plan2, undefined, { "src/New.tsx": "export const N = 1;\n" }, { app_base: "a".repeat(40), app_delete: ["server.mjs"] })) as any;
  assert.ok(ch.app);
  assert.deepEqual([published.at(-1)!.args.base, published.at(-1)!.args.delete], ["a".repeat(40), ["server.mjs"]]);
  appHeads["acme-agents/acme-app"] = undefined;
  await assert.rejects(propose("acme-app", withRepo, "Third.", undefined, code, { app_delete: ["x.ts"] }), /doesn't exist yet/);
  assert.equal(branches().length, 2, "each proposal is one module commit, without the app files");
});

import { execFileSync } from "node:child_process";
import { createReadStream, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createAppRepo } from "../src/app-repo.ts";

test("an app's repo is read through the code host's head and snapshot ops: its index and one file", async () => {
  const src = mkdtempSync(`${tmpdir()}/app-src-`);
  mkdirSync(`${src}/src`);
  writeFileSync(`${src}/server.mjs`, "// serve\n");
  writeFileSync(`${src}/src/App.tsx`, "export const App = 1;\n");
  const tgz = `${src}.tgz`;
  execFileSync("tar", ["-czf", tgz, "-C", src, "."]);
  const sha = "c".repeat(40);
  const asked: string[] = [];
  const ask = async (module: string, op: string) => {
    asked.push(`${module}:${op}`);
    if (op === "head") return Object.assign((async function* () { yield JSON.stringify({ sha }); })(), { statusCode: 200, headers: {} }) as any;
    return Object.assign(createReadStream(tgz), { statusCode: 200, headers: { "x-aidenhq-commit": sha } }) as any;
  };
  const repo = createAppRepo(ask as any);
  assert.deepEqual((await repo.files("acme-agents/x")).files.map((f) => f.path), ["server.mjs", "src/App.tsx"]);
  assert.equal((await repo.file("acme-agents/x", "src/App.tsx")).text, "export const App = 1;\n");
  writeFileSync(`${src}/src/key.ts`, `const k = "${j("sk-", "proj-abcdefghijklmnopqrstuvwxyz0123456789")}";\n`);
  execFileSync("tar", ["-czf", tgz, "-C", src, "."]);
  await assert.rejects(repo.file("acme-agents/x", "src/key.ts"), /credential/);
  await assert.rejects(repo.file("acme-agents/x", "../etc/passwd"), /isn't a file/);
  assert.ok(asked.every((a) => a.startsWith("apps-platform:")), "under apps-platform's own grant");
});
