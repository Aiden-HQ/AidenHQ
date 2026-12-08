import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentId, SandboxId, WorkspaceId } from "../../src/kinds/index.ts";
import { codeHostFor, gitCache, localCodeHost, stagedRef, type AgentCalls, type CodeHost, type PublishFacts } from "../../src/sandbox/index.ts";
import { itemOwner } from "../../src/work/index.ts";
import { calls, fnCall, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// ADR 0024: an Engineer under Codex publishes a branch of its computer's clone with `code.publish`. Its computer uploads the branch
// (a bundle the kernel stages per run and branch); the call is the box's MCP call as the attempt that holds the task, and the push
// is code.push's: the same write record, scope, publish rules, review and executor. Real git, local bare remotes.

let w: LoopWorld | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = async (cwd: string, ...args: string[]) => {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
};
const SBX = SandboxId.parse("sbx_0123456789abcdef0123abcd");

function stubLauncher() {
  const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/runs" ? Response.json([]) : new Response("{}", { status: 503 })) });
  cleanup.push(() => void server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

async function rig(o: { facts?: PublishFacts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codex-publish-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  // The computer's clone: origin is local/demo, as the runner brings it.
  const clone = join(dir, "clone");
  await git(dir, "init", "-q", "-b", "main", clone);
  await Bun.write(join(clone, "VERSION"), "v0\n");
  await git(clone, "add", "-A");
  await git(clone, "commit", "-q", "-m", "base");
  const base = await git(clone, "rev-parse", "HEAD");
  for (const r of ["demo", "other", "instance"]) await git(dir, "clone", "-q", "--bare", clone, join(remotes, `${r}.git`));
  await git(clone, "fetch", "-q", join(remotes, "demo.git"), "+refs/heads/*:refs/remotes/origin/*");
  const codeHost: CodeHost = codeHostFor({ local: localCodeHost(remotes) });
  const reviewed: string[] = [];
  const l = await loopWorld({
    review: async (r) => (reviewed.push(r.write.tool), { decision: "approve", reason: "test" }),
    sandbox: {
      launcher: { url: stubLauncher(), key: () => "k", boxUrl: "http://10.231.10.1:8200" },
      codeHost,
      dataDir: dir,
      // local/other is reachable but outside the install's repositories.
      scope: { listed: (repo) => repo === "local/demo", agentsOrgs: () => ["local"] },
      publish: { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => [] },
      ...(o.facts ? { facts: o.facts } : {}),
      price: () => "unlisted",
      openrouterKey: () => undefined,
      image: () => "img",
      backstopMs: 60_000,
    },
  });
  w = l;
  // The Engineer: granted code.publish, its run waiting on its agent box (it asked a question; the wait is moved onto the box).
  const agent = await l.agent("eng");
  for (const t of ["publish", "publish_reviewed", "apply"]) await l.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'code', $3)", [l.ws, agent, t]);
  l.replyAs(agent, { events: calls(fnCall("c1", "core__ask", JSON.stringify({ question: "Which one?" }))) });
  const task = await l.task(agent, { title: "Fix local/demo" });
  await until("the run waits", async () => (await l.q("select 1 from core.attempts where task_id = $1 and waiting is not null", [task])).length > 0);
  const item = String((await l.q("select item from core.pending where task_id = $1", [task]))[0]?.item);
  const spec = {
    sandbox: SBX, mode: "agent", prompt: "p", handbook: "", fresh: true, repos: ["local/demo"], notes: [], web: false, agent: "Engineer", harness: "codex",
    model: "m", effort: "high", models: ["m"], skills: [], deadlineAt: new Date(Date.now() + 3_600_000).toISOString(), kernelUrl: "http://10.231.10.1:8200",
  };
  await l.q("insert into core.sandboxes (workspace_id, id, kind, work_item, launched_by, agent_id, task_id, state, spec) values ($1, $2, 'session', $3, 'x', $4, $5, 'running', $6)", [l.ws, SBX, item, agent, task, JSON.stringify(spec)]);
  const origin = String((await l.q("select origin_key from core.work_items where id = $1", [item]))[0]?.origin_key);
  await l.q("update core.attempts set waiting = jsonb_set(waiting, '{name}', to_jsonb($2::text)) where task_id = $1 and state = 'running'", [task, `${origin}:sandbox:${SBX}`]);
  const owner = await l.core.store.tx((tx) => itemOwner(tx, WorkspaceId.parse(l.ws), item));
  const ac: AgentCalls | undefined = l.core.agentCalls;
  if (!owner.ref || !ac) throw new Error("no attempt or no agent calls");
  const caller = (untrusted = false) => ({ ws: WorkspaceId.parse(l.ws), sandbox: SBX, gen: 1, kind: "session" as const, ref: owner.ref!, item, untrusted, envelope: null });
  const number = Number((await l.q("select number from core.tasks where id = $1", [task]))[0]?.number);
  const cache = gitCache(dir, codeHost);
  // `aidenhq publish`: a commit on `branch` in the clone, bundled as the box command bundles it and staged as the upload route stages it.
  const uploaded = new Map<string, string>();
  const upload = async (branch: string, o: { repo?: string; file?: string; from?: string; files?: Record<string, string> } = {}) => {
    await git(clone, "checkout", "-q", "-B", branch, o.from ?? base);
    for (const [f, text] of Object.entries(o.files ?? { [o.file ?? "VERSION"]: `${branch} ${Date.now()}\n` })) {
      await mkdir(dirname(join(clone, f)), { recursive: true });
      await Bun.write(join(clone, f), text);
    }
    await git(clone, "add", "-A");
    await git(clone, "commit", "-q", "-m", `change on ${branch}`);
    const sha = await git(clone, "rev-parse", "HEAD");
    await git(clone, "update-ref", `refs/aidenhq/publish/${sha}`, sha);
    const file = join(dir, `${sha}.bundle`);
    await git(clone, "bundle", "create", "-q", file, `refs/aidenhq/publish/${sha}`, "--not", "--remotes=origin");
    const repo = o.repo ?? "local/demo";
    await cache.fetch(repo);
    expect(await cache.stage(repo, file, stagedRef(SBX, branch))).toBe(sha);
    uploaded.set(`${repo} ${branch}`, sha);
    return sha;
  };
  const publish = (branch: string, o: { repo?: string; tool?: string; untrusted?: boolean; head?: string } = {}) =>
    ac.call(caller(o.untrusted), `code__${o.tool ?? "publish"}`, { repo: o.repo ?? "local/demo", branch, head: o.head ?? uploaded.get(`${o.repo ?? "local/demo"} ${branch}`) ?? "0".repeat(40) });
  const tip = async (branch: string, repo = "demo") => {
    const p = Bun.spawn(["git", "--git-dir", join(remotes, `${repo}.git`), "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { stdout: "pipe" });
    const out = (await new Response(p.stdout).text()).trim();
    return (await p.exited) === 0 ? out : null;
  };
  return { l, agent, task, number, ac, caller, upload, publish, tip, reviewed, base, cache, dir, remotes };
}

test("code.publish pushes the branch the run uploaded, through code.push's write record and rules", async () => {
  const r = await rig();
  // Only a Codex run is offered it: the box's MCP lists it, and the owned loop's tools never did (its request carried none).
  expect((await r.ac.tools(r.caller()))?.map((t) => t.name)).toEqual(expect.arrayContaining(["code__publish", "code__publish_reviewed"]));
  const asked = JSON.stringify(r.l.bodies(AgentId.parse(r.agent)));
  expect(asked).toContain("core__ask");
  expect(asked).not.toContain("code__publish");

  const branch = `agent/${r.number}/topic`;
  const head = await r.upload(branch);
  // A remote branch named like the commit (the kernel's cache mirrors it) never stands in for the commit pushed.
  await git(r.dir, "--git-dir", join(r.remotes, "demo.git"), "update-ref", `refs/heads/${head}`, r.base);
  const out = await r.publish(branch, { head });
  expect(out.isError).toBe(false);
  expect(await r.tip(branch)).toBe(head);
  // Published: its staged upload is gone.
  expect(await r.cache.resolve("local/demo", stagedRef(SBX, branch))).toBeUndefined();
  const [write] = await r.l.q("select tool, state, args from core.writes where connection = 'code'");
  expect(write).toMatchObject({ tool: "publish", args: { session: SBX, repo: "local/demo", branch, head } });
  expect(await r.l.q("select body from events.log where kind = 'code.pushed'")).toHaveLength(1);
  // A later upload of the branch is a later publish; the first write's head was the one it sent.
  const next = await r.upload(branch, { from: head });
  // A call naming the commit it uploaded refuses when the branch was uploaded again since.
  expect((await r.publish(branch, { head })).text).toContain("state_mismatch");
  expect((await r.publish(branch, { head: next })).isError).toBe(false);
  expect(await r.tip(branch)).toBe(next);
}, 60_000);

test("code.publish refuses what code.push refuses: scope, nothing uploaded, an untrusted task, another branch's PR head, and tier", async () => {
  const headElsewhere: PublishFacts = { facts: async (_repo, branch) => (branch.endsWith("/fork") ? { ship: { number: 7, generation: 1, expected: "", branch, headRepo: "someone/fork", headRef: "patch" } } : {}) };
  const r = await rig({ facts: headElsewhere });
  const branch = `agent/${r.number}/topic`;
  const said = async (b: string, o: { repo?: string; tool?: string; untrusted?: boolean } = {}) => (await r.publish(b, o)).text;

  // Never uploaded from this run.
  expect(await said(`agent/${r.number}/nothing`)).toContain("nothing_uploaded");
  // Outside the install's repositories, though the code host reaches it.
  await r.upload(branch, { repo: "local/other" });
  expect(await said(branch, { repo: "local/other" })).toContain("repo_out_of_scope");
  expect(await r.tip(branch, "other")).toBeNull();
  // A PR whose head lives in a fork.
  await r.upload(`agent/${r.number}/fork`);
  expect(await said(`agent/${r.number}/fork`)).toContain("ship_fork");
  // The default branch of an agents-org repo needs review: code.publish says so, and publish_reviewed is reviewed, then sent.
  const onMain = await r.upload("main");
  expect(await said("main")).toContain("needs_review");
  expect(await said("main", { tool: "publish_reviewed" })).not.toContain("error:");
  expect(r.reviewed).toEqual(["publish_reviewed"]);
  expect(await r.tip("main")).toBe(onMain);

  // An untrusted run is offered no code tool at all, and a task marked untrusted publishes nothing either way.
  await r.upload(branch);
  expect(await said(branch, { tool: "publish_reviewed" })).toContain("no_review_needed");
  expect(await said(branch, { untrusted: true })).toContain("unknown_tool");
  await r.l.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'fork')", [r.l.ws, r.task]);
  expect(await said(branch)).toContain("untrusted_session");
  expect(await r.tip(branch)).toBeNull();
}, 60_000);

test("code.apply lands one local module's folder from a branch on the instance's main, and nothing else", async () => {
  const r = await rig();
  const kit = { "modules/kit/manifest.yaml": "protocol: 2\nname: kit\ntitle: Kit\ndescription: A module.\n", "modules/kit/skills/hello/SKILL.md": "# hello\n" };
  const instance = "local/instance";
  const main = async () => (await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "rev-parse", "main")).trim();
  const was = await main();
  const apply = (branch: string, repo = instance) => r.publish(branch, { repo, tool: "apply" });
  const refusedWith = async (res: Awaited<ReturnType<typeof apply>>) => JSON.stringify(res);

  // Another repository is published, never applied.
  await r.upload("a/other", { repo: "local/demo", files: kit });
  expect(await refusedWith(await apply("a/other", "local/demo"))).toContain("not_instance_repo");
  // One module's folder at a time: a branch that also changes another file or module lands nothing.
  await r.upload("a/two", { repo: instance, files: { ...kit, "modules/other/manifest.yaml": "x" } });
  expect(await refusedWith(await apply("a/two"))).toContain("one_module");
  await r.upload("a/outside", { repo: instance, files: { ...kit, "instance.yaml": "x" } });
  expect(await refusedWith(await apply("a/outside"))).toContain("one_module");
  expect(await main()).toBe(was);
  // The library module goes through library_change, whose checks apply would bypass.
  await r.upload("a/lib", { repo: instance, files: { "modules/library/manifest.yaml": "protocol: 2\nname: library\ntitle: Library\ndescription: x\n" } });
  expect(await refusedWith(await apply("a/lib"))).toContain("use_library_change");
  // PLAN.md is apply's own: an edit to it is refused, never silently dropped.
  await r.upload("a/plan", { repo: instance, files: { ...kit, "modules/kit/PLAN.md": "my plan\n" } });
  expect(await refusedWith(await apply("a/plan"))).toContain("plan_generated");
  // The module's own checks still hold: no manifest, no module.
  await r.upload("a/bare", { repo: instance, files: { "modules/kit/skills/hello/SKILL.md": "# hello\n" } });
  expect(await refusedWith(await apply("a/bare"))).toContain("bad_proposal");

  // The change lands as one commit on the main, after the AI reviewer read it.
  const head = await r.upload("a/kit", { repo: instance, files: kit });
  const out = await apply("a/kit");
  expect(out.isError).toBe(false);
  expect(r.reviewed).toContain("apply");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "rev-parse", `${landed}^`)).toBe(was);
  expect((await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "diff", "--name-only", was, landed)).split("\n").sort()).toEqual(["modules/kit/PLAN.md", "modules/kit/manifest.yaml", "modules/kit/skills/hello/SKILL.md"]);
  expect(head).not.toBe(landed);

  // A branch behind the main (another apply landed since) is told to merge it in.
  await r.upload("a/stale", { repo: instance, from: was, files: { ...kit, "modules/kit/skills/hello/SKILL.md": "# changed\n" } });
  expect(await refusedWith(await apply("a/stale"))).toContain("base_moved");
  expect(await main()).toBe(landed);
  // A task that ran code from outside the repository applies nothing.
  await git(r.dir, "--git-dir", join(r.dir, "clone", ".git"), "fetch", "-q", join(r.remotes, "instance.git"), "main");
  await r.upload("a/next", { repo: instance, from: landed, files: { ...kit, "modules/kit/skills/hello/SKILL.md": "# again\n" } });
  await r.l.q("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'test') on conflict do nothing", [r.l.ws, r.task]);
  expect(await refusedWith(await apply("a/next"))).toContain("untrusted_session");
  expect(await main()).toBe(landed);
}, 60_000);
