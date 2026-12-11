import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPinDrift } from "../../src/lifecycle/index.ts";
import type { WriteRecord } from "../../src/writes/index.ts";
import { changeRefusal, codeHostFor, codePush, gitCache, launcherClient, localCodeHost, openPrFacts } from "../../src/sandbox/index.ts";
import { createAgent, grant, type AttemptCtx, type IncidentPort } from "../../src/work/index.ts";
import { codePart } from "../../src/code/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";

// 2026-12-11: a fix committed straight to the instance's main (49233cf, modules/library) never ran: a local module runs only the
// commit a reviewed write pinned, and nothing noticed main had moved past it. Now the kernel's minute check files the drift as
// one fleet task, and the Steward's reviewed `code.pin_module` pins it, the reviewer reading the whole change from the running
// pin (the direct commit's diff included), never just the write's own.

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

test("a pin change refuses a binary diff: the review reads text only", () => {
  const binary = "diff --git a/modules/notes/bin.dat b/modules/notes/bin.dat\nnew file mode 100644\nindex 0000000..1111111\nGIT binary patch\nliteral 4\nLcmZ?wbhEHbRA\n\n";
  expect(changeRefusal({ cut: false, diff: binary, declared: new Set() })).toMatchObject({ kind: "refused", code: "binary_in_review" });
  expect(changeRefusal({ cut: false, diff: "--- a/x\n+++ b/x\n+text\n", declared: new Set() })).toBeUndefined();
});

const MANIFEST = "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: notes\ntitle: Notes\ndescription: The agents' notes.\nagents:\n  scribe: { name: Scribe, description: Keeps the notes. }\n";
const SKILL = (body: string) => `---\nname: tidy\ndescription: How notes are kept.\n---\n${body}\n`;

test("a direct commit to a loaded local module is a fleet task until the Steward's reviewed pin, whose review reads that commit's diff, catches up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lmp-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const seed = join(dir, "seed");
  await git(dir, "init", "-q", "-b", "main", seed);
  await Bun.write(join(seed, "modules/notes/manifest.yaml"), MANIFEST);
  await Bun.write(join(seed, "modules/notes/skills/tidy/SKILL.md"), SKILL("Keep notes short."));
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", "base");
  const inst = join(remotes, "instance.git");
  await git(dir, "clone", "-q", "--bare", seed, inst);
  const base = await git(dir, "--git-dir", inst, "rev-parse", "main");
  const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/runs" ? Response.json([]) : new Response("{}", { status: 503 })) });
  cleanup.push(() => void server.stop(true));
  const codeHost = codeHostFor({ local: localCodeHost(remotes) });
  const scope = { listed: (repo: string) => repo.startsWith("local/"), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => [] };
  const reviewed: WriteRecord[] = [];
  const x = await world({
    parts: { code: codePart },
    review: async ({ write }) => (reviewed.push(write), { decision: "approve", reason: "test" }),
    sandbox: { launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "k", boxUrl: "http://10.231.10.1:8200" }, codeHost, dataDir: dir, scope, publish, price: () => "unlisted", openrouterKey: () => undefined, image: () => "img", backstopMs: 60_000 },
  });
  w = x;
  const owner = (sql: string, p: unknown[] = []) => x.db.owner.pool.query(sql, [x.ws, ...p]);
  // The module runs, pinned at the base commit.
  await owner("insert into core.modules (workspace_id, name, tier, digest, state, source) values ($1, 'notes', 'local', 'd', 'loaded', $2)", [JSON.stringify({ repo: "local/instance", path: "modules/notes", sha: base, digest: "d" })]);
  const steward = await x.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await x.tx((t) => grant(t, steward, "code", "pin_module"));
  // The Steward's run on the drift task pins the module through the reviewed write.
  const filed = Promise.withResolvers<string>();
  const got: { r?: { kind: string } } = {};
  x.bodies.set(steward, async (ctx: AttemptCtx) => {
    if (ctx.task !== (await filed.promise) || got.r) return {};
    got.r = await ctx.tool("pin", { connection: "code", tool: "pin_module", args: { name: "notes" } });
    return {};
  });

  // A fix committed straight to main.
  const clone = join(dir, "clone");
  await git(dir, "clone", "-q", inst, clone);
  await Bun.write(join(clone, "modules/notes/skills/tidy/SKILL.md"), SKILL("Keep notes short. Date every entry."));
  // The instance rules of an agent the module declares run with its pin too.
  mkdirSync(join(clone, "agents"), { recursive: true });
  await Bun.write(join(clone, "agents/scribe.md"), "Write in the past tense.\n");
  await git(clone, "add", "-A");
  await git(clone, "commit", "-qm", "fix: date notes");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  const tip = await git(dir, "--git-dir", inst, "rev-parse", "main");

  const run: IncidentPort = (_ws, fn) => x.tx(fn);
  const drift = x.core.pinDrift;
  if (!drift) throw new Error("the runtime offers no drift check");
  const check = () => checkPinDrift({ store: x.core.store, ws: x.ws, run, drift: (names) => drift(x.ws, names) });
  const tasks = async () => (await owner("select t.id, t.status, t.assignee_agent_id, t.title, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where t.workspace_id = $1 and m.marker = 'incident:core:modules|drift:notes' order by t.number")).rows;

  // The minute check files one task for the fleet's settler, naming the fix; a second pass (and more commits) adds nothing.
  await check();
  await check();
  const [task, ...more] = await tasks();
  expect(more).toEqual([]);
  expect(task).toMatchObject({ status: "open", assignee_agent_id: steward, title: "The local module notes does not run what the instance's main holds for it" });
  expect(task?.body).toContain("modules/notes/skills/tidy/SKILL.md");
  expect(task?.body).toContain("agents/scribe.md");
  expect(task?.body).toContain('`code.pin_module` { "name": "notes" }');

  filed.resolve(String(task?.id));
  await until("the pin", async () => (got.r ? true : undefined), 30_000);
  // This rig's runtime pins nothing (no module host), so the reviewed write reaches its send and fails there, saying why.
  expect(JSON.stringify(got.r)).toContain("this install pins no local modules");
  // The reviewer read the whole change from the running pin to main: the direct commit's diff.
  const read = reviewed.find((r) => r.tool === "pin_module");
  expect(read?.args).toMatchObject({ name: "notes", sha: tip, from: base });
  expect(JSON.stringify(read?.args)).toContain("+Keep notes short. Date every entry.");
  expect(JSON.stringify(read?.args)).toContain("+Write in the past tense.");

  // This rig's runtime pins nothing, so the stored write is sent again with a pin that moves the module's source.
  const [row] = (await owner("select id, tool, args, effect_key from core.writes where workspace_id = $1 and connection = 'code' and tool = 'pin_module'")).rows;
  const pins: [string, string][] = [];
  const pin = async (name: string, sha: string, current?: () => Promise<boolean>) => {
    if (current && !(await current())) return "moved";
    pins.push([name, sha]);
    await owner("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [name, sha]);
    return undefined;
  };
  const exec = codePush({ store: x.core.store, git: gitCache(dir, codeHost), codeHost, launcher: launcherClient({ url: `http://127.0.0.1:${server.port}`, key: () => "k" }), facts: openPrFacts(codeHost), scope: { ...scope, ...publish }, pin }).executor;
  expect(await exec.execute({ ws: x.ws, writeId: row.id, connection: "code", tool: "pin_module", args: row.args, effectKey: `${row.effect_key}-again` })).toMatchObject({ outcome: "delivered", result: { module: "notes", commit: tip } });
  expect(pins).toEqual([["notes", tip]]);

  // The pin caught up: the task closes itself, and there is nothing left to pin.
  await check();
  expect((await tasks()).map((t) => t.status)).toEqual(["done"]);
}, 90_000);
