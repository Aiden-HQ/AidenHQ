import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskId } from "../../src/kinds/index.ts";
import { codeHostFor, codePush, gitCache, launcherClient, localCodeHost, openPrFacts } from "../../src/sandbox/index.ts";
import { comment, grant, type AttemptCtx } from "../../src/work/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";
import { codePart } from "../../src/code/index.ts";

// A library change whose commit already landed (the answer was lost, or the kernel restarted mid-send) still runs the module
// pin: executing it again, or reading its status, reports it delivered only after the idempotent pin ran.

let w: World | undefined;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  await w?.close();
  w = undefined;
  for (const f of cleanup.splice(0).reverse()) await f();
});

const git = async (cwd: string, ...args: string[]) => {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${err}`);
  return out.trim();
};

async function rig(files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lcp-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const seed = join(dir, "seed");
  await git(dir, "init", "-q", "-b", "main", seed);
  await Bun.write(join(seed, "VERSION"), "v0\n");
  for (const [path, text] of Object.entries(files)) await Bun.write(join(seed, path), text);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", "base");
  await git(dir, "clone", "-q", "--bare", seed, join(remotes, "instance.git"));
  const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/runs" ? Response.json([]) : new Response("{}", { status: 503 })) });
  cleanup.push(() => void server.stop(true));
  const codeHost = codeHostFor({ local: localCodeHost(remotes) });
  const scope = { listed: (repo: string) => repo.startsWith("local/"), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => ["security.finding_verdict"] };
  const x = await world({
    parts: { code: codePart },
    review: async () => ({ decision: "approve", reason: "test" }),
    sandbox: { launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "k", boxUrl: "http://10.231.10.1:8200" }, codeHost, dataDir: dir, scope, publish, price: () => "unlisted", openrouterKey: () => undefined, image: () => "img", backstopMs: 60_000 },
  });
  w = x;
  const exec = (pin: (name: string, sha: string) => Promise<string | undefined>) =>
    codePush({ store: x.core.store, git: gitCache(dir, codeHost), codeHost, launcher: launcherClient({ url: `http://127.0.0.1:${server.port}`, key: () => "k" }), facts: openPrFacts(codeHost), scope: { ...scope, ...publish }, pin }).executor;
  return { x, dir, inst: join(remotes, "instance.git"), exec };
}

test("a library change already landed is pinned when executed again or read by status", async () => {
  const r = await rig();
  const a = await r.x.agent("eng");
  await r.x.tx((x) => grant(x, a, "code", "library_change"));
  const skill = "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n";
  const own = Promise.withResolvers<TaskId>();
  const got: { r?: { kind: string } } = {};
  r.x.bodies.set(a, async (ctx: AttemptCtx) => {
    if (ctx.task !== (await own.promise)) return {};
    got.r = await ctx.tool("lib", { connection: "code", tool: "library_change", args: { changes: [{ kind: "skill", name: "owner-taste", text: skill }, { kind: "skills", add: ["library.owner-taste"] }], why: "twice" } });
    return {};
  });
  const task = await r.x.task(a);
  own.resolve(task);
  await r.x.settled(task);
  await r.x.tx((x) => comment(x, task, { body: "push", by: r.x.owner }));
  await until("the library change", async () => (got.r ? true : undefined), 30_000);
  expect(got.r?.kind).toBe("ok");
  const landed = await git(r.dir, "--git-dir", r.inst, "rev-parse", "main");

  const [row] = await r.x.q("select id, tool, args, effect_key from core.writes where connection = 'code'");
  const pins: [string, string][] = [];
  const ok = r.exec(async (name, sha) => void pins.push([name, sha]));
  const bad = r.exec(async () => "the module did not load");

  // Executing the write again finds the commit landed: the pin still runs, at the landed tip.
  const again = await ok.execute({ ws: r.x.ws, writeId: row.id, connection: "code", tool: row.tool, args: row.args, effectKey: `${row.effect_key}-again` });
  expect(again).toMatchObject({ outcome: "delivered", result: { commit: landed } });
  expect(again).not.toMatchObject({ result: { not_applied: expect.anything() } });
  expect(pins).toEqual([["library", landed]]);

  // Reading its status runs the same pin.
  const st = await ok.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key });
  expect(st).toMatchObject({ state: "delivered", result: { commit: landed } });
  expect(pins).toEqual([["library", landed], ["library", landed]]);

  // A pin that fails is said in the result, in both paths.
  const failed = await bad.execute({ ws: r.x.ws, writeId: row.id, connection: "code", tool: row.tool, args: row.args, effectKey: `${row.effect_key}-bad` });
  expect(failed).toMatchObject({ outcome: "delivered", result: { not_applied: expect.stringContaining("the module did not load") } });
  expect(await bad.status?.({ ws: r.x.ws, connection: "code", effectKey: row.effect_key })).toMatchObject({ state: "delivered", result: { not_applied: expect.stringContaining("the module did not load") } });
}, 60_000);

// 2026-12-10: the library an older kernel wrote said `core: ^1.0.0`, so after module API 2 every library_change was refused
// with it and only the owner could fix it. The kernel writes the library's header, so the settler's next change fixes it.
test("a library an older kernel wrote is fixed by the next library change, which lands with this kernel's header", async () => {
  const skill = "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n";
  const r = await rig({ "modules/library/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: library\ntitle: library\ndescription: The agents' own skills.\n", "modules/library/skills/owner-taste/SKILL.md": skill });
  const a = await r.x.agent("fleet-steward");
  await r.x.tx((x) => grant(x, a, "code", "library_change"));
  const own = Promise.withResolvers<TaskId>();
  const got: { r?: { kind: string } } = {};
  r.x.bodies.set(a, async (ctx: AttemptCtx) => {
    if (ctx.task !== (await own.promise)) return {};
    got.r = await ctx.tool("lib", { connection: "code", tool: "library_change", args: { changes: [{ kind: "skills", add: ["library.owner-taste"] }], why: "the library is refused at load: refresh its header" } });
    return {};
  });
  const task = await r.x.task(a);
  own.resolve(task);
  await r.x.settled(task);
  await r.x.tx((x) => comment(x, task, { body: "push", by: r.x.owner }));
  await until("the library change", async () => (got.r ? true : undefined), 30_000);
  expect(got.r?.kind).toBe("ok");
  const manifest = Bun.YAML.parse(await git(r.dir, "--git-dir", r.inst, "show", "main:modules/library/manifest.yaml")) as Record<string, unknown>;
  expect(manifest).toMatchObject({ core: "^2.0.0", agent_skills: { "fleet-steward": ["library.owner-taste"] } });
}, 60_000);

test("two git caches over one directory never fetch the same repository together", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lcp-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const seed = join(dir, "seed");
  await git(dir, "init", "-q", "-b", "main", seed);
  await Bun.write(join(seed, "VERSION"), "v0\n");
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", "base");
  await git(dir, "clone", "-q", "--bare", seed, join(remotes, "instance.git"));
  const caches = [0, 1].map(() => gitCache(dir, codeHostFor({ local: localCodeHost(remotes) })));
  const fetched = await Promise.all(Array.from({ length: 12 }, (_, i) => caches[i % 2]!.fetch("local/instance")));
  expect(fetched.every((f) => f.defaultBranch === "main")).toBe(true);
});
