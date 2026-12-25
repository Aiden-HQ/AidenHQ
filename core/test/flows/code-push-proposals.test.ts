import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeDigest } from "@aidenhq/core-sdk";
import { type TaskId } from "../../src/kinds/index.ts";

import { codeHostFor, codePush, gitCache, installCodeTools, localCodeHost, openPrFacts } from "../../src/sandbox/index.ts";
import type { ToolResult } from "../../src/writes/index.ts";
import { comment, type AttemptCtx } from "../../src/work/index.ts";
import { grant } from "../grant.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";
import { git, remotesAt, run, runCleanup } from "./code-push-kit.ts";

// The code connection's writes through the write record, on real Postgres and real git, the remotes local bare repos (the
// local arm needs no token). A publish is an Engineer's run's `code.publish`: its computer uploaded the branch (a bundle the
// kernel stages per run and branch) and its box calls the tool while its attempt waits on it. A proposal is an agent's call.


let w: World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
  await runCleanup();
});

// Module API 3 removed the retired coding-session pushes: their tool rows and grants go when the code tools are written.
test("a code tool no longer declared loses its row and its grants", async () => {
  const r = await setup();
  const a = await r.x.agent("eng");
  await r.x.tx(async (x) => {
    await x.tx.query("insert into core.tools (workspace_id, connection, tool, access) values ($1, 'code', 'push', 'write') on conflict do nothing", [x.ws]);
    await grant(x, a, "code", "push");
    await installCodeTools(x.tx, x.ws);
  });
  expect(await r.x.q("select tool from core.tools where connection = 'code' and tool = 'push' union all select tool from core.grants where connection = 'code' and tool = 'push'")).toEqual([]);
  expect(await r.x.q("select tool from core.tools where connection = 'code' and tool = 'publish'")).toEqual([{ tool: "publish" }]);
}, 60_000);

// A proposal's world: the remotes and an agent whose body files the given calls on its first work item.
type Rig = Awaited<ReturnType<typeof setup>>;
async function setup() {
  const { dir, remotes, base } = await remotesAt("propose-");
  const codeHost = codeHostFor({ local: localCodeHost(remotes) });
  const scope = { listed: (repo: string) => repo.startsWith("local/"), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => ["security.finding_verdict"] };
  const x = (w = await world({
    parts: { code: codePart },
    review: async () => ({ decision: "approve", reason: "test" }),
    sandbox: { launcher: { url: "http://127.0.0.1:9", key: () => "k", boxUrl: "http://10.231.10.1:8200" }, codeHost, dataDir: dir, scope, publish, price: () => "unlisted", openrouterKey: () => undefined, image: () => "img", backstopMs: 60_000 },
  }));
  return { x, dir, base, remotes, codeHost, scope, publish };
}

async function pusher(r: Rig, key = "eng", module?: string) {
  const a = await r.x.agent(key, false, module);
  for (const t of ["propose_module", "library_change"]) await r.x.tx((x) => grant(x, a, "code", t));
  const got = new Map<string, ToolResult>();
  const calls: { name: string; tool: string; args: unknown }[] = [];
  // Only the pusher's own task makes the calls: a task filed for the same agent meanwhile wakes it too.
  const own = Promise.withResolvers<TaskId>();
  r.x.bodies.set(a, async (ctx: AttemptCtx) => {
    if (ctx.task !== (await own.promise)) return {};
    for (const c of calls.splice(0)) got.set(c.name, await ctx.tool(c.name, { connection: "code", tool: c.tool, args: c.args }));
    return {};
  });
  const task = await r.x.task(a);
  own.resolve(task);
  await r.x.settled(task);
  // Runs the calls on a fresh work item of the task.
  const push = async (...cs: { name: string; tool: string; args: unknown }[]) => {
    const n = (await r.x.attempts(task)).length;
    calls.push(...cs);
    await r.x.tx((x) => comment(x, task, { body: "push", by: r.x.owner }));
    await until("the push attempt", async () => (await r.x.q("select 1 from core.attempts where task_id = $1 and state <> 'running'", [task])).length > n || undefined, 30_000);
  };
  return { agent: a, task, got, push };
}
const code = (r: ToolResult | undefined) => (r?.kind === "refused" ? r.code : r?.kind);

test("a library change lands the local library module's files in one commit, on the instance's main", async () => {
  const r = await setup();
  const p = await pusher(r);
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  const base = await main();
  const skill = "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n";
  await p.push(
    { name: "bad", tool: "library_change", args: { changes: [{ kind: "skill", name: "owner-taste", text: "no frontmatter" }], why: "evidence" } },
    { name: "ok", tool: "library_change", args: { changes: [{ kind: "skill", name: "owner-taste", text: skill }, { kind: "skills", add: ["library.owner-taste"] }], why: "the owner corrected me twice" } },
  );
  expect(code(p.got.get("bad"))).toBe("bad_skill");
  expect(code(p.got.get("ok"))).toBe("ok");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/library/PLAN.md", "modules/library/manifest.yaml", "modules/library/skills/owner-taste/SKILL.md"]);
  expect(await git(r.dir, "--git-dir", inst, "show", `${landed}:modules/library/manifest.yaml`)).toContain("library.owner-taste");
  // The next change builds on the module as it landed, its generated PLAN.md left out of the input.
  await p.push({ name: "again", tool: "library_change", args: { changes: [{ kind: "skills", remove: ["library.owner-taste"] }], why: "taste moved to the reviewer" } });
  expect(code(p.got.get("again"))).toBe("ok");
  expect(await git(r.dir, "--git-dir", inst, "show", `${await main()}:modules/library/manifest.yaml`)).not.toContain("agent_skills");
}, 60_000);

test("a routine change to a routine the agent's own module declares lands in that module, not the library", async () => {
  const r = await setup();
  const p = await pusher(r, "eng", "design");
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  // The instance's main carries the caller's local module `design`, declaring the seeded `<key>-improve_note` routine.
  const seed = join(r.dir, "seed-design");
  await git(r.dir, "clone", "-q", join(r.remotes, "instance.git"), seed);
  const designManifest = "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: design\ntitle: Design\ndescription: Design module\nagents:\n  eng: { name: Eng, description: d }\nroutines:\n  eng-improve_note: { title: Improve Eng, agent: eng, description: d, schedules: [{ schedule: '0 9 * * 1' }] }\n";
  mkdirSync(join(seed, "modules/design"), { recursive: true });
  await Bun.write(join(seed, "modules/design/manifest.yaml"), designManifest);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "seed design module");
  await git(seed, "push", "-q", "origin", "main");
  // The module runs that commit, and a note committed straight to main since does not run yet: the routine edit carries it, and
  // the reviewer reads it as part of the pin's whole change from the running pin.
  await r.x.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state, source) values ($1, 'design', 'local', 'd', 'loaded', $2)", [r.x.ws, JSON.stringify({ repo: "local/instance", path: "modules/design", sha: await main(), digest: "d" })]);
  const pinned = await main();
  await Bun.write(join(seed, "modules/design/NOTES.md"), "Straight to main.\n");
  await git(seed, "add", "-A");
  await git(seed, "commit", "-qm", "direct note");
  await git(seed, "push", "-q", "origin", "main");
  const base = await main();
  await p.push({ name: "local", tool: "library_change", args: { changes: [{ kind: "routine_def", key: "improve_note", routine: { title: "Improve Eng", description: "Read the taste skill.", schedules: [{ schedule: "0 20 * * 1" }] } }], why: "the seeded routine's schedule moved" } });
  expect(code(p.got.get("local"))).toBe("ok");
  const [write] = await r.x.q("select args from core.writes where connection = 'code' and tool = 'library_change'");
  expect(write.args.from).toBe(pinned);
  expect(write.args.change).toContain("+Straight to main.");
  expect(write.args.change).toContain("Read the taste skill.");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  // The commit is the declaring module's folder only; the library is untouched.
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/design/PLAN.md", "modules/design/manifest.yaml"]);
  const next = z.object({ routines: z.record(z.string(), z.unknown()) }).parse(Bun.YAML.parse(await git(r.dir, "--git-dir", inst, "show", `${landed}:modules/design/manifest.yaml`)));
  expect(next.routines["eng-improve_note"]).toMatchObject({ agent: "eng", description: "Read the taste skill.", schedules: [{ schedule: "0 20 * * 1" }] });
  await expect(git(r.dir, "--git-dir", inst, "show", `${landed}:modules/library/manifest.yaml`)).rejects.toThrow();
}, 60_000);

test("a module proposal writes only its module path at its base", async () => {
  const r = await setup();
  const p = await pusher(r);
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  const base = await main();
  const kit = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: Kit\ndescription: A proposed module.\n", "skills/hello/SKILL.md": "# hello\n", "src/client.ts": "const token = context.account.accessToken;\n" };
  const proposal = (o: object = {}) => ({ name: "kit", base, files: kit, plan: "Add kit.", ...o });
  await p.push(
    { name: "outside", tool: "propose_module", args: proposal({ files: { ...kit, "../../instance.yaml": "x" } }) },
    { name: "secret", tool: "propose_module", args: proposal({ files: { ...kit, "x.ts": `const k = "${"sk-or-" + "a".repeat(40)}";` } }) },
    { name: "bearer", tool: "propose_module", args: proposal({ files: { ...kit, "x.ts": `headers["Authorization"] = "Bearer ${"q".repeat(32)}";` } }) },
    { name: "hosted", tool: "propose_module", args: proposal({ files: { ...kit, "manifest.yaml": `protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: K\ndescription: K.\nhosts: ["https://${"sk-or-" + "b".repeat(40)}@x.io"]\n` } }) },
    { name: "stale", tool: "propose_module", args: proposal({ base: "1".repeat(40) }) },
    { name: "misnamed", tool: "propose_module", args: proposal({ files: { ...kit, "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: other\ntitle: O\ndescription: O.\n" } }) },
  );
  expect(code(p.got.get("misnamed"))).toBe("bad_proposal");
  expect(code(p.got.get("outside"))).toBe("bad_proposal");
  expect(code(p.got.get("secret"))).toBe("bad_proposal");
  expect(code(p.got.get("bearer"))).toBe("bad_proposal");
  expect(JSON.stringify(p.got.get("hosted"))).not.toContain("sk-or-");
  expect(code(p.got.get("stale"))).toBe("base_moved");
  expect(await main()).toBe(base);
  await p.push({ name: "ok", tool: "propose_module", args: proposal() });
  expect(code(p.got.get("ok"))).toBe("ok");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/kit/PLAN.md", "modules/kit/manifest.yaml", "modules/kit/skills/hello/SKILL.md", "modules/kit/src/client.ts"]);
  // The write bound the commit before sending, and status finds it in history even after the main moved on.
  const [row] = await r.x.q("select effect_key, args from core.writes where connection = 'code' and tool = 'propose_module' and state = 'delivered'");
  expect(row.args.expected).toBe(landed);
  // Main moves past the proposal: a child commit on top of it.
  const clone = join(r.dir, "inst-clone");
  await git(r.dir, "clone", "-q", inst, clone);
  await git(clone, "commit", "-q", "--allow-empty", "-m", "later");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  expect(await main()).not.toBe(landed);
  const exec = codePush({ store: r.x.core.store, git: gitCache(r.dir, r.codeHost), codeHost: r.codeHost, facts: openPrFacts(r.codeHost), scope: { ...r.scope, ...r.publish } }).executor;
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A write stored by an older kernel, before it bound the pin change, still decodes: its landed commit still proves delivered.
  // The digest is over the stored args, so an old-shaped row carries its own (recomputed here as that kernel stored it).
  const [legacy] = (await r.x.db.owner.pool.query("select connection, tool, account, args, rendered from core.writes where workspace_id = $1 and connection = 'code' and tool = 'propose_module' and state = 'delivered'", [r.x.ws])).rows;
  const old = structuredClone(legacy.args);
  delete old.from;
  delete old.change;
  await r.x.db.owner.pool.query("update core.writes set args = $2::jsonb, digest = $3 where workspace_id = $1 and connection = 'code' and tool = 'propose_module' and state = 'delivered'", [r.x.ws, JSON.stringify(old), writeDigest({ connection: legacy.connection, tool: legacy.tool, account: legacy.account, args: old, rendered: legacy.rendered })]);
  expect(await exec.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered" });
  // A proposal on the old base now is refused, and a plain push to the instance repo stays refused.
  const moved = await main();
  // The same proposal again (a retry after a lost answer) is delivered by the commit already in history: nothing new lands.
  await p.push({ name: "repeat", tool: "propose_module", args: proposal() });
  expect(code(p.got.get("repeat"))).toBe("ok");
  expect(await main()).toBe(moved);
  await p.push({ name: "again", tool: "propose_module", args: proposal({ plan: "Again." }) });
  expect(code(p.got.get("again"))).toBe("base_moved");
  expect(await main()).toBe(moved);
  // A task that ran code from outside the repository proposes nothing.
  await r.x.db.owner.pool.query("insert into core.code_untrusted (workspace_id, task_id, why) values ($1, $2, 'test') on conflict do nothing", [r.x.ws, p.task]);
  await p.push({ name: "untrusted", tool: "propose_module", args: proposal({ base: moved, plan: "Untrusted." }) });
  expect(code(p.got.get("untrusted"))).toBe("untrusted_session");
  expect(await main()).toBe(moved);
}, 60_000);

test("a new module's own files are not counted again against its pin change's size", async () => {
  const r = await setup();
  const p = await pusher(r);
  const base = (await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "rev-parse", "main")).trim();
  // The files are the proposal itself, within its own bounds; only the folder diff (which the review already reads as `files`)
  // must not tip the pin change over its size.
  const body = "x".repeat(40_000);
  const files = {
    "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: big\ntitle: Big\ndescription: Big.\n",
    "skills/a/SKILL.md": body,
    "skills/b/SKILL.md": body,
    "skills/c/SKILL.md": body,
    "skills/d/SKILL.md": body,
  };
  await p.push({ name: "big", tool: "propose_module", args: { name: "big", base, files, plan: "Add big." } });
  expect(code(p.got.get("big"))).toBe("ok");
  const [write] = await r.x.q("select args from core.writes where connection = 'code' and tool = 'propose_module' and state = 'delivered'");
  expect(write.args.from).toBeNull();
  expect(write.args.change).toBe("");
}, 60_000);

test("the owner's own proposal, from their session, lands the same commit and is retried as one", async () => {
  const r = await setup();
  const inst = join(r.remotes, "instance.git");
  const main = async () => (await git(r.dir, "--git-dir", inst, "rev-parse", "main")).trim();
  const base = await main();
  const files = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: kit\ntitle: Kit\ndescription: A proposed module.\n", "skills/hello/SKILL.md": "# hello\n" };
  const args = { name: "kit", base, files, plan: "Add kit." };
  const own = (a: object, key: string) => r.x.core.writes.ownerWrite(r.x.ws, { connection: "code", tool: "propose_module", args: a, user: r.x.ownerId, key });
  expect((await own({ ...args, base: "1".repeat(40) }, "k0")).kind).toBe("refused");
  expect(await main()).toBe(base);
  expect((await own(args, "k1")).kind).toBe("ok");
  const landed = await main();
  expect(await git(r.dir, "--git-dir", inst, "rev-parse", `${landed}^`)).toBe(base);
  expect((await git(r.dir, "--git-dir", inst, "diff", "--name-only", base, landed)).split("\n").sort()).toEqual(["modules/kit/PLAN.md", "modules/kit/manifest.yaml", "modules/kit/skills/hello/SKILL.md"]);
  // The same request again is the same write: nothing new lands.
  expect((await own(args, "k1")).kind).toBe("ok");
  expect(await main()).toBe(landed);
}, 60_000);

test("an official module's name is never proposed", async () => {
  const r = await setup();
  const p = await pusher(r);
  await r.x.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state) values ($1, 'github', 'official', 'd', 'loaded') on conflict do nothing", [r.x.ws]);
  const base = (await git(r.dir, "--git-dir", join(r.remotes, "instance.git"), "rev-parse", "main")).trim();
  await p.push({ name: "o", tool: "propose_module", args: { name: "github", base, files: { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: github\ntitle: G\ndescription: G.\n" }, plan: "x" } });
  expect(code(p.got.get("o"))).toBe("official_module");
}, 60_000);

