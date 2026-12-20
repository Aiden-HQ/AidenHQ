import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codePart } from "../../src/code/index.ts";
import { AgentId } from "../../src/kinds/index.ts";
import { codeHostFor, localCodeHost } from "../../src/sandbox/index.ts";
import { fileVault } from "../file-vault.ts";
import { answer, calls, fnCall, loopWorld } from "../loop-world.ts";
import { hostWorld } from "../modhost-world.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const writeModule = (dir: string, name: string, agents: { key: string; name: string; handbook: string }[]) => {
  mkdirSync(dir, { recursive: true });
  const lines = ["protocol: 2", "version: 1.0.0", "core: ^3.0.0", `name: ${name}`, `title: ${name}`, "description: A test module.", "agents:"];
  for (const a of agents) {
    lines.push(`  ${a.key}:`, `    name: ${a.name}`, "    description: A test agent.");
    mkdirSync(join(dir, "agents", a.key), { recursive: true });
    writeFileSync(join(dir, "agents", a.key, "AGENTS.md"), a.handbook);
  }
  writeFileSync(join(dir, "manifest.yaml"), `${lines.join("\n")}\n`);
  return dir;
};

// A local pin's placed folder: module/ holds the manifest and handbooks, rules/ its instance rules.
const pin = (root: string, name: string, agents: { key: string; name: string; handbook: string }[], rules: Record<string, string> = {}) => {
  const holder = join(root, "pin-" + name, "abc123");
  const dir = writeModule(join(holder, "module"), name, agents);
  mkdirSync(join(holder, "rules"), { recursive: true });
  for (const [key, text] of Object.entries(rules)) writeFileSync(join(holder, "rules", `${key}.md`), text);
  return { name, tier: "local" as const, dir };
};

// A local bare instance repository as the local code host serves it (`<dir>/<name>.git` on main).
const localInstanceRepo = (localDir: string, files: Record<string, string | Buffer>) => {
  const work = mkdtempSync(join(tmpdir(), "ahq-instance-work-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: localDir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.test" };
  const git = (cwd: string, ...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd, env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  git(work, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "instance");
  mkdirSync(localDir, { recursive: true });
  git(localDir, "clone", "-q", "--bare", work, "aidenhq-instance.git");
};

// Commits files to a local bare instance repository's main, as a change to the repository after startup.
const pushInstance = (localDir: string, files: Record<string, string | Buffer>) => {
  const work = mkdtempSync(join(tmpdir(), "ahq-instance-push-"));
  cleanups.push(() => rmSync(work, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.test" };
  const git = (cwd: string, ...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd, env, stdin: "ignore" });
    if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  git(work, "clone", "-q", join(localDir, "aidenhq-instance.git"), "repo");
  const repo = join(work, "repo");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "instance update");
  git(repo, "push", "-q", "origin", "main");
};

test("a module load seeds rules from the instance and from a local pin's own rules, and a saved self_change survives a later load", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ahq-rules-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const official = join(scratch, "official");
  writeModule(join(official, "official-mod"), "official-mod", [
    { key: "off-bot", name: "Off Bot", handbook: "Official handbook." },
    { key: "cap-bot", name: "Cap Bot", handbook: "Cap handbook." },
    { key: "unruled-bot", name: "Unruled Bot", handbook: "Unruled handbook." },
    { key: "constructor", name: "Constructor Bot", handbook: "Constructor handbook." },
    { key: "nul-bot", name: "Nul Bot", handbook: "Nul handbook." },
    { key: "emoji-bot", name: "Emoji Bot", handbook: "Emoji handbook." },
  ]);
  const pinOne = pin(scratch, "pin-mod", [{ key: "pin-bot", name: "Pin Bot", handbook: "Pin handbook." }], { "pin-bot": "Pin rules for pin-bot.\n" });
  const pinBare = pin(scratch, "bare-mod", [{ key: "bare-bot", name: "Bare Bot", handbook: "Bare handbook." }]);
  const pinNul = pin(scratch, "nul-pin-mod", [{ key: "nul-pin-bot", name: "Nul Pin Bot", handbook: "Nul pin handbook." }], { "nul-pin-bot": "Pin rules with a \u0000 NUL." });
  const seed = "Rule one.\nRule two.\nRule three.\nRule four.";
  const trimmed = "Rule one.\nRule two.\nRule three.";
  const x = await hostWorld({
    dirs: { official, pinned: [pinOne, pinBare, pinNul] },
    instance: {
      agentRules: {
        "off-bot": `  ${seed}\n\n`,
        "cap-bot": "x".repeat(20_001),
        "pin-bot": "Instance head must not win.",
        "bare-bot": "Instance head must not win either.",
        "nul-bot": "Instance rules with a \u0000 NUL.",
        "emoji-bot": `${"x".repeat(19_999)}\u{1F600}tail`,
      },
    },
    review: async () => ({ decision: "approve", reason: "looks fine" }),
  });
  cleanups.push(() => x.close());
  const rows = Object.fromEntries((await x.q("select id, key, handbook, rules from core.agents order by key")).map((r) => [String(r.key), r]));
  expect(rows["off-bot"]).toMatchObject({ handbook: "Official handbook.", rules: seed });
  expect(rows["unruled-bot"]).toMatchObject({ handbook: "Unruled handbook.", rules: null });
  expect(rows["constructor"]).toMatchObject({ handbook: "Constructor handbook.", rules: null });
  expect(rows["pin-bot"]).toMatchObject({ handbook: "Pin handbook.", rules: "Pin rules for pin-bot." });
  expect(rows["bare-bot"]).toMatchObject({ handbook: "Bare handbook.", rules: null });
  // A NUL byte cannot be stored: the rule is unreadable, so its stored rule stays and the module still loads.
  expect(rows["nul-bot"]).toMatchObject({ handbook: "Nul handbook.", rules: null });
  expect(rows["nul-pin-bot"]).toMatchObject({ handbook: "Nul pin handbook.", rules: null });
  expect(String(rows["cap-bot"]?.rules).length).toBe(20_000);
  // A non-BMP character across the cap is dropped whole: PostgreSQL cannot store a lone high surrogate.
  expect(rows["emoji-bot"]).toMatchObject({ handbook: "Emoji handbook.", rules: "x".repeat(19_999) });

  // self_change overrides the seed; a later module load re-seeds the default but keeps the saved value.
  const offBot = AgentId.parse(String(rows["off-bot"]?.id));
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'self_change')", [x.ws, offBot]);
  let result: unknown;
  x.bodies.set(offBot, async (ctx) => {
    result = await ctx.tool("change", { connection: "core", tool: "self_change", args: { changes: [{ kind: "rules", text: trimmed }], why: "pruned the stale rule" } });
    return {};
  });
  const task = await x.task(offBot);
  await x.settled(task);
  expect(result).toMatchObject({ kind: "ok" });
  const saved = async () => (await x.q("select a.rules, s.overridden, s.seeded from core.agents a join core.subject_revs s on s.workspace_id = a.workspace_id and s.subject_key = 'agent:' || a.id::text || ':rules' where a.key = $1", ["off-bot"]))[0];
  expect(await saved()).toMatchObject({ rules: trimmed, overridden: true, seeded: seed });
  expect((await x.q("select via from core.revisions order by seq desc limit 1"))[0]?.via).toBe("agent");
  expect(await x.host.publish(x.host.registry.modules.get("official-mod")!)).toEqual({ ok: true });
  expect(await saved()).toMatchObject({ rules: trimmed, overridden: true, seeded: seed });

  // A team member copies its template's live rules, as it copies its handbook.
  const subject = { kind: "setting" as const, key: "teams" };
  const [cur] = await x.core.settings.read(x.ws, [subject]);
  const teams = await x.core.settings.ownerSave(
    x.ws,
    x.ownerId,
    [{ subject, value: { alpha: { template: "official-mod.off-bot", members: { "member-bot": { name: "Member Bot" } } } }, base: cur?.rev ?? 0 }],
    "board",
  );
  expect(teams).toMatchObject({ revision: expect.any(String) });
  expect((await x.q("select module, template, handbook, rules from core.agents where key = 'member-bot'"))[0]).toEqual({
    module: "official-mod",
    template: "off-bot",
    handbook: "Official handbook.",
    rules: trimmed,
  });

  // No instance rules were read on this start: stored rules stay untouched rather than being seeded null.
  const again = await x.restart();
  cleanups.push(() => again.close());
  expect(await saved()).toMatchObject({ rules: trimmed, overridden: true, seeded: seed });
}, 90_000);

test("a module agent's compiled prompt carries repo instance rules under stored rules, and self_change wins over a later load", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ahq-rules-prompt-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const official = join(scratch, "official");
  const handbook = "# Mod A\n\nKeep the records accurate.";
  writeModule(join(official, "mod-a"), "mod-a", [
    { key: "mod-a-bot", name: "Mod A Bot", handbook },
    { key: "bad-bot", name: "Bad Bot", handbook: "Bad handbook." },
    { key: "nul-bot", name: "Nul Bot", handbook: "Nul handbook." },
  ]);
  const seed = "Rule one.\nRule two.\nRule three.\nRule four.";
  const trimmed = "Rule one.\nRule two.\nRule three.";
  const localDir = join(scratch, "local");
  localInstanceRepo(localDir, {
    "agents/mod-a-bot.md": `  ${seed}\n`,
    "agents/bad-bot.md": Buffer.from([0xff, 0xfe]),
    "agents/nul-bot.md": Buffer.from("Rules with a \u0000 NUL."),
    "agents/not_a_key.md": "An underscore key is no agent key.",
    "agents/nested/x.md": "A nested file is no rule.",
    "agents/nested/unrelated.txt": "x".repeat(3_300_000),
  });
  const vault = fileVault(mkdtempSync(join(tmpdir(), "ahq-rules-vault-")));
  await vault.put("agent_token_key", "k".repeat(48));
  await vault.put("send_auth_key", "send-auth-key-0123456789-0123456789");
  const w = await loopWorld({
    modules: { dirs: { official }, runDir: mkdtempSync(join(tmpdir(), "ahq-rules-run-")), vault, livenessMs: 30_000, credentials: { headers: async () => undefined } },
    sandbox: { codeHost: codeHostFor({ local: localCodeHost(localDir) }), dataDir: scratch },
    review: async () => ({ decision: "approve", reason: "looks fine" }),
  });
  cleanups.push(() => w.close());
  const bot = AgentId.parse(String((await w.q("select id from core.agents where key = 'mod-a-bot'"))[0]?.id));
  expect(await w.q("select key, handbook, rules from core.agents order by key")).toEqual([
    { key: "bad-bot", handbook: "Bad handbook.", rules: null },
    { key: "mod-a-bot", handbook, rules: seed },
    { key: "nul-bot", handbook: "Nul handbook.", rules: null },
  ]);

  const run = async (agent: AgentId, key: string, extra?: { tool: string; args: unknown }) => {
    const turn = extra ? calls(fnCall(key, `core__${extra.tool}`, JSON.stringify(extra.args))) : calls(fnCall(key, "core__task_get", "{}"));
    w.replyAs(agent, { events: turn }, { events: answer("done") });
    const task = await w.task(agent);
    await w.settled(task);
  };
  await run(bot, "r1");
  const first = (await w.specs(bot))[0]?.handbook ?? "";
  expect(first).toContain(`## Module handbook (published by the module)\n\n${handbook}`);
  expect(first).toContain(`## Your stored rules (the whole file self_change replaces)\n\n${seed}`);
  expect(first.indexOf("# Mod A")).toBeLessThan(first.indexOf("## Your stored rules"));

  await w.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'self_change')", [w.ws, bot]);
  await run(bot, "s1", { tool: "self_change", args: { changes: [{ kind: "rules", text: trimmed }], why: "pruned the stale rule" } });
  expect(w.calls(bot).find((c) => c.name === "core__self_change")).toMatchObject({ isError: false });
  const row = async () => (await w.q("select a.rules, s.overridden, s.seeded from core.agents a join core.subject_revs s on s.workspace_id = a.workspace_id and s.subject_key = 'agent:' || a.id::text || ':rules' where a.id = $1", [bot]))[0];
  expect(await row()).toMatchObject({ rules: trimmed, overridden: true, seeded: seed });

  expect(await w.core.modules!.publish(w.core.modules!.registry.modules.get("mod-a")!)).toEqual({ ok: true });
  expect(await row()).toMatchObject({ rules: trimmed, overridden: true, seeded: seed });
  await run(bot, "r2");
  const second = (await w.specs(bot)).at(-1)?.handbook ?? "";
  expect(second).toContain(`## Your stored rules (the whole file self_change replaces)\n\n${trimmed}`);
  expect(second).not.toContain("Rule four.");
}, 120_000);

// A stub computers launcher: the background passes ask it for runs and leave everything else to the module host.
const stubLauncher = () => {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      return u.pathname === "/runs" ? Response.json([]) : req.method === "DELETE" || u.pathname.endsWith("/context") ? Response.json({ ok: true }) : new Response("{}", { status: 503 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, key: () => "launcher-key", boxUrl: "http://127.0.0.1:8200" };
};

const codeSandbox = (localDir: string, dataDir: string, launcher: ReturnType<typeof stubLauncher>) => ({
  launcher,
  codeHost: codeHostFor({ local: localCodeHost(localDir) }),
  dataDir,
  scope: { listed: () => false, agentsOrgs: () => [] },
  price: () => "unlisted" as const,
  openrouterKey: () => undefined,
  image: () => "aidenhq-computer:test",
  backstopMs: 60_000,
});

test("instance rules refresh from the repository on a republish and on Reset, while self_change does not reseed them", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ahq-rules-refresh-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const official = join(scratch, "official");
  writeModule(join(official, "refresh-mod"), "refresh-mod", [{ key: "refresh-bot", name: "Refresh Bot", handbook: "Refresh handbook." }]);
  const localDir = join(scratch, "local");
  localInstanceRepo(localDir, { "agents/refresh-bot.md": "Old instance rule.\n" });
  const x = await hostWorld({
    dirs: { official },
    code: codeSandbox(localDir, scratch, stubLauncher()),
    parts: { code: codePart },
    review: async () => ({ decision: "approve", reason: "looks fine" }),
  });
  cleanups.push(() => x.close());
  const row = async () => (await x.q("select a.id, a.rules, s.overridden, s.seeded from core.agents a left join core.subject_revs s on s.workspace_id = a.workspace_id and s.subject_key = 'agent:' || a.id::text || ':rules' where a.key = 'refresh-bot'"))[0];
  expect(await row()).toMatchObject({ rules: "Old instance rule.", overridden: false, seeded: "Old instance rule." });

  // The repository changes: a republish reads its new head and seeds the new default.
  pushInstance(localDir, { "agents/refresh-bot.md": "New instance rule.\n" });
  expect(await x.host.publish(x.host.registry.modules.get("refresh-mod")!)).toEqual({ ok: true });
  expect(await row()).toMatchObject({ rules: "New instance rule.", overridden: false, seeded: "New instance rule." });

  // self_change wins and keeps writing stored rules; a self_change event does not reseed the default from the repository.
  const bot = AgentId.parse(String((await row()).id));
  await x.q("insert into core.grants (workspace_id, agent_id, connection, tool) values ($1, $2, 'core', 'self_change')", [x.ws, bot]);
  let result: unknown;
  x.bodies.set(bot, async (ctx) => {
    result = await ctx.tool("change", { connection: "core", tool: "self_change", args: { changes: [{ kind: "rules", text: "Edited rules." }], why: "pruned the stale rule" } });
    return {};
  });
  const task = await x.task(bot);
  await x.settled(task);
  expect(result).toMatchObject({ kind: "ok" });
  pushInstance(localDir, { "agents/refresh-bot.md": "Later instance rule.\n" });
  await x.host.converge();
  expect(await row()).toMatchObject({ rules: "Edited rules.", overridden: true, seeded: "New instance rule." });

  // A Reset saves null and reads the current repository: the refreshed default lands even without a republish.
  const [rev] = await x.q("select rev from core.subject_revs where workspace_id = $1 and subject_key = 'agent:' || $2 || ':rules'", [x.ws, bot.toLowerCase()]);
  const saved = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject: { kind: "agent", agent: bot, field: "rules" }, value: null, base: Number(rev?.rev ?? 0) }], "board");
  expect(saved).toMatchObject({ revision: expect.any(String) });
  await x.host.converge();
  expect(await row()).toMatchObject({ rules: "Later instance rule.", overridden: false, seeded: "Later instance rule." });
}, 90_000);

test("setting the instance repository after startup seeds the module agents' rules, and a failed read leaves them untouched", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ahq-rules-configure-"));
  cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
  const official = join(scratch, "official");
  writeModule(join(official, "late-mod"), "late-mod", [{ key: "late-bot", name: "Late Bot", handbook: "Late handbook." }]);
  const localDir = join(scratch, "local");
  const x = await hostWorld({
    dirs: { official },
    code: codeSandbox(localDir, scratch, stubLauncher()),
    parts: { code: codePart },
    review: async () => ({ decision: "approve", reason: "looks fine" }),
  });
  cleanups.push(() => x.close());
  const row = async () => (await x.q("select a.rules, s.seeded from core.agents a left join core.subject_revs s on s.workspace_id = a.workspace_id and s.subject_key = 'agent:' || a.id::text || ':rules' where a.key = 'late-bot'"))[0];
  expect(await row()).toMatchObject({ rules: null, seeded: null });

  // The repository is created and configured after startup: the next converge pass reads it and seeds the rules.
  localInstanceRepo(localDir, { "agents/late-bot.md": "Configured rule.\n" });
  const subject = { kind: "setting" as const, key: "instance_repo" };
  const [cur] = await x.core.settings.read(x.ws, [subject]);
  const saved = await x.core.settings.ownerSave(x.ws, x.ownerId, [{ subject, value: "local/aidenhq-instance", base: cur?.rev ?? 0 }], "board");
  expect(saved).toMatchObject({ revision: expect.any(String) });
  await x.host.converge();
  expect(await row()).toMatchObject({ rules: "Configured rule.", seeded: "Configured rule." });

  // A read failure keeps the stored rule and its default: an unreachable repository is never taken for "no rules".
  rmSync(join(localDir, "aidenhq-instance.git"), { recursive: true, force: true });
  expect(await x.host.publish(x.host.registry.modules.get("late-mod")!)).toEqual({ ok: true });
  expect(await row()).toMatchObject({ rules: "Configured rule.", seeded: "Configured rule." });
}, 90_000);
