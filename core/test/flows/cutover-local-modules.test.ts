import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cutoverPart, localManifests, localModulesFinal, localModulesTask, portLocalModules, STEPS, stageCopy, verifyImport, type StepCtx } from "../../src/cutover/index.ts";
import { fetchLocal, loadModules, pinnedRoots, placeLocal, type FetchOpts, type Registry } from "../../src/modhost/index.ts";
import { seedDefault, type ModuleFacts, type SettingsPorts } from "../../src/settings/index.ts";
import { world } from "../fixture.ts";

// Every install's own local modules carried at cutover (owner, 2026-12-07): an instance repository holding legacy-format local
// modules, ported by the codemod, committed, staged at that commit and pinned by the import. One module ports clean, one needs
// an agent (a webhook routine), one comes from a leftover apps.yaml, and one was ported by hand already.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const OFFICIAL = join(import.meta.dir, "../../modules");

function sh(cwd: string, ...argv: string[]): string {
  // Fixture commits never sign, whatever the person running the tests has set.
  const r = Bun.spawnSync(argv[0] === "git" ? ["git", "-c", "commit.gpgsign=false", ...argv.slice(1)] : argv, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x.test" }, stdin: "ignore" });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
const write = (root: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
};

const LEGACY: Record<string, string> = {
  "modules/notes/module.yaml": "name: notes\ntitle: Notes\ndescription: Keeps the owner's notes.\nagents:\n  note-taker:\n    name: Nora\n    title: Takes notes.\n    description: Takes the owner's notes.\n    heartbeat: true\n    department: Office\n",
  "modules/notes/agents/note-taker/AGENTS.md": "Take notes.",
  "modules/relay/module.yaml": "name: relay\ntitle: Relay\ndescription: Relays hooks.\nagents:\n  relay-bot:\n    name: Rel\n    title: Relays.\n    description: Relays hooks.\nroutines:\n  on-hook:\n    title: On hook\n    agent: relay-bot\n    description: A hook came in.\n    webhook: true\n",
  "modules/relay/agents/relay-bot/AGENTS.md": "Relay.",
  "modules/done/module.yaml": "name: done\ntitle: Done\ndescription: Ported by hand.\n",
  "modules/done/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: done\ntitle: Done\ndescription: Ported by hand, kept as it is.\n",
  "apps.yaml": "apps:\n  - name: digest\n    description: A daily digest.\n    repo: acme/digest\n    owner: note-taker\n    port: 8080\n    health: { url: 'http://app:8080/health' }\n    share: { host: digest.example.com }\n",
  "agents/note-taker.md": "Instance rules for Nora.",
  "instance.yaml": "settings: {}\n",
};

test("the codemod ports each local module into a scratch copy and says which port clean", () => {
  const instance = temp("inst-");
  write(instance, LEGACY);
  const before = readdirSync(join(instance, "modules", "notes"));
  const scratch = temp("scratch-");
  const ported = portLocalModules(instance, scratch, OFFICIAL);
  expect(ported.map((m) => [m.module, m.state, m.apps])).toEqual([
    ["digest", "ported", ["digest"]],
    ["done", "kept", []],
    ["notes", "ported", []],
    ["relay", "needs_agent", []],
  ]);
  // Its webhook routine is a step left for a person, written as a marker the loader refuses.
  const relay = ported.find((m) => m.module === "relay")!;
  expect(relay.findings.some((f) => f.level === "todo" && f.path === "routines.on-hook.webhook")).toBe(true);
  expect(readFileSync(join(scratch, "modules/relay/manifest.yaml"), "utf8")).toContain("TODO(port)");
  // Legacy's heartbeat is the routine the official modules declare for it.
  const notes = Bun.YAML.parse(readFileSync(join(scratch, "modules/notes/manifest.yaml"), "utf8")) as { routines: Record<string, { agent: string; concurrency: string }> };
  expect(notes.routines["note-taker-check-in"]).toMatchObject({ agent: "note-taker", concurrency: "skip_if_active" });
  // The apps.yaml app is a module of its own; its share stays the owner's setting, carried from legacy's registry.
  const digest = readFileSync(join(scratch, "modules/digest/manifest.yaml"), "utf8");
  expect(digest).toContain("own_repo: acme/digest");
  expect(digest).not.toContain("share");
  // The hand-ported manifest is kept, and the instance checkout is only read.
  expect(readFileSync(join(scratch, "modules/done/manifest.yaml"), "utf8")).toContain("kept as it is");
  expect(readdirSync(join(instance, "modules", "notes"))).toEqual(before);
  expect(existsSync(join(instance, "modules", "digest"))).toBe(false);
});

test("a module placed from the staged commit has the digest a fetch of that commit gives", async () => {
  const repo = temp("repo-");
  sh(repo, "git", "init", "-q", "-b", "main");
  write(repo, { "modules/kit/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: kit\ntitle: Kit\ndescription: A kit.\nagents:\n  kit-bot: { name: Kit Bot }\n", "modules/kit/agents/kit-bot/AGENTS.md": "Hi.", "agents/kit-bot.md": "Rules.", "agents/other.md": "Not kit's." });
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-q", "-m", "c");
  const sha = sh(repo, "git", "rev-parse", "HEAD");
  const fetch: FetchOpts = { cacheDir: temp("cache-") };
  const fetched = await fetchLocal(fetch, temp("pins-"), { url: repo }, "kit", sha);
  const placed = placeLocal(temp("pins-"), "kit", { module: join(repo, "modules/kit"), rules: join(repo, "agents") });
  if ("refused" in fetched || "refused" in placed) throw new Error("refused");
  expect(placed.digest).toBe(fetched.digest);
});

test("the import pins each clean module at the instance commit, keeps the rest off, and files one task for them", async () => {
  // The instance repository after the cutover verb's commit: the ported manifests beside the legacy files.
  const instance = temp("inst-");
  write(instance, LEGACY);
  sh(instance, "git", "init", "-q", "-b", "main");
  sh(instance, "git", "add", "-A");
  sh(instance, "git", "commit", "-q", "-m", "legacy");
  const scratch = temp("scratch-");
  const ported = portLocalModules(instance, scratch, OFFICIAL);
  for (const m of ported.filter((x) => x.written)) cpSync(join(scratch, "modules", m.module, "manifest.yaml"), join(instance, "modules", m.module, "manifest.yaml"));
  sh(instance, "git", "add", "-A");
  sh(instance, "git", "commit", "-q", "-m", "cutover");
  const sha = sh(instance, "git", "rev-parse", "HEAD");
  // A working-tree edit after the commit is not what the pin carries.
  writeFileSync(join(instance, "modules/notes/agents/note-taker/AGENTS.md"), "An uncommitted edit.");

  // Legacy's root names the checkout; the staged copy holds the modules as that commit has them.
  const legacy = temp("legacy-");
  write(legacy, { ".env": `AIDENHQ_INSTANCE_DIR=${instance}\nAIDENHQ_INSTANCE_REPO=acme/instance\n`, "config/modules.json": JSON.stringify([{ name: "notes", enabled: true }, { name: "relay", enabled: true }, { name: "digest", enabled: true }, { name: "done", enabled: false }]) });
  const staged = join(temp("staged-"), "legacy");
  await stageCopy({ from: legacy, to: staged, now: new Date(), instanceSha: sha });
  expect(readFileSync(join(staged, "instance/modules/notes/agents/note-taker/AGENTS.md"), "utf8")).toBe("Take notes.");

  let registry: Registry | undefined;
  const facts = (): ModuleFacts[] => [...(registry?.modules.values() ?? [])].map((m) => ({ name: m.name, tier: m.tier, requires: [], settings: {}, writeTools: [], safeguard: false, foreign: false, validates: false, secrets: {} }));
  const ports: SettingsPorts = { modules: () => facts(), ceilingOf: async (_tx, _ws, _agent, tools) => tools };
  const w = await world({ parts: { cutover: cutoverPart }, settings: ports, review: async () => ({ decision: "approve", reason: "fine" }), reopen: { whenOpen: () => new Promise<void>(() => undefined), isOpen: () => false } });
  cleanups.push(() => w.close());
  const architect = await w.agent("architect");
  const pins = temp("pins-");
  const run = temp("run-");
  // The module host's convergence on a saved pin: every pinned source loads from the pin store.
  const load = async () =>
    (registry = await loadModules(w.core.store, w.ws, { official: temp("official-"), pinned: await pinnedRoots(w.core.store, w.ws, { root: pins, fetch: { cacheDir: temp("cache-") }, marketplaces: [] }) }, { settings: { get: () => undefined }, bundles: { lib: run, out: join(run, "bundles"), sdk: join(run, "sdk.js"), builder: join(run, "bundle.ts") }, sandbox: { unavailable: "no worker" }, decl: { seed: seedDefault, timezone: "UTC", now: () => new Date() } }));
  const ctx: StepCtx = {
    store: w.core.store, owner: w.db.owner, ws: w.ws, src: { root: staged, pcSchema: "cutover_pc", warehouseUrl: "" }, stage: "final", now: () => new Date(), dumpSchema: async () => "", settings: w.core.settings,
    work: { engine: w.core.engine, now: () => new Date(), attests: () => false },
    localPins: { place: (name, from) => placeLocal(pins, name, from), load },
  };
  const counts = await localModulesFinal(ctx);
  expect(counts).toMatchObject({ legacy: 4, imported: 3, dropped: { needs_agent: 1 } });

  const rows = await w.q("select name, tier, state, enabled, source from core.modules where workspace_id = $1 and tier = 'local' order by name", [w.ws]);
  expect(rows.map((r) => [r.name, r.state, r.enabled])).toEqual([
    ["digest", "loaded", true],
    ["done", "refused", false],
    ["notes", "loaded", true],
  ]);
  expect(rows.find((r) => r.name === "notes")?.source).toMatchObject({ repo: "acme/instance", path: "modules/notes", sha });
  // The agents' instance rules came with the pin, and nothing of the module that needs an agent loaded.
  expect(Object.keys(registry?.modules.get("notes")?.manifest.agents ?? {})).toEqual(["note-taker"]);
  expect(registry?.modules.has("relay")).toBe(false);
  // The agent of the module that stays off is kept under that module, off, for its legacy tasks and its later load.
  expect(await w.q("select key, name, module, enabled from core.agents where workspace_id = $1 and key = 'relay-bot'", [w.ws])).toEqual([{ key: "relay-bot", name: "Rel", module: "relay", enabled: false }]);

  // Nothing is filed before the tasks step, which keeps legacy task numbers; the task step after it files the one task.
  expect(await w.q("select count(*)::int as n from core.tasks where workspace_id = $1", [w.ws])).toEqual([{ n: 0 }]);
  await localModulesTask(ctx);
  const tasks = await w.q("select title, body, assignee_agent_id from core.tasks where workspace_id = $1", [w.ws]);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ title: "Finish porting local module relay to the new core", assignee_agent_id: architect });
  expect(String(tasks[0]?.body)).toContain("routines.on-hook.webhook");
  expect(String(tasks[0]?.body)).toContain("legacy-archive/local-modules/relay/");
  const report = await w.q("select kind, ref from cutover.report where workspace_id = $1 order by kind, ref", [w.ws]);
  expect(report).toEqual([{ kind: "local_module", ref: "relay" }]);

  // Verification reads that task, its input and its queued turn as the import's own.
  const verified = await verifyImport(w.db.owner, { root: staged, pcSchema: "cutover_pc", warehouseUrl: null });
  expect(verified.checks.find((c) => c.name === "history")).toMatchObject({ ok: true });

  // A repeated stage converges: the same pins, still one task.
  await localModulesFinal(ctx);
  await localModulesTask(ctx);
  expect(await w.q("select count(*)::int as n from core.tasks where workspace_id = $1", [w.ws])).toEqual([{ n: 1 }]);
}, 60_000);

test("a scratch folder that overlaps the checkout, or holds a port already, is refused before anything is written", () => {
  const instance = temp("inst-");
  write(instance, LEGACY);
  expect(() => portLocalModules(instance, instance, OFFICIAL)).toThrow("overlaps");
  expect(() => portLocalModules(instance, join(instance, "out"), OFFICIAL)).toThrow("overlaps");
  const scratch = temp("scratch-");
  portLocalModules(instance, scratch, OFFICIAL);
  expect(() => portLocalModules(instance, scratch, OFFICIAL)).toThrow("exists already");
  expect(readdirSync(join(instance, "modules")).sort()).toEqual(["done", "notes", "relay"]);
});

test("a hand-written manifest that is not YAML needs an agent; the other modules still port", () => {
  const instance = temp("inst-");
  write(instance, { ...LEGACY, "modules/done/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: [unclosed\n" });
  const ported = portLocalModules(instance, temp("scratch-"), OFFICIAL);
  expect(ported.map((m) => [m.module, m.state])).toEqual([["digest", "ported"], ["done", "needs_agent"], ["notes", "ported"], ["relay", "needs_agent"]]);
});

test("a hand-ported manifest written before manifests named their version is kept and plans", () => {
  const instance = temp("inst-");
  write(instance, { ...LEGACY, "modules/done/manifest.yaml": "protocol: 2\nname: done\ntitle: Done\ndescription: Ported by hand before version and core.\n" });
  const scratch = temp("scratch-");
  const ported = portLocalModules(instance, scratch, OFFICIAL);
  expect(ported.map((m) => [m.module, m.state])).toEqual([["digest", "ported"], ["done", "kept"], ["notes", "ported"], ["relay", "needs_agent"]]);
  expect(localManifests(scratch, ported).map((m) => m.name)).toEqual(["digest", "done", "notes"]);
});

test("a heartbeat of some hours keeps its interval; one that does not divide the day needs an agent and never loads", async () => {
  const instance = temp("inst-");
  const agent = (heartbeat: string) => `agents:\n  bot:\n    name: Bot\n    title: A bot.\n    description: A bot.\n    heartbeat: ${heartbeat}\n`;
  write(instance, { "modules/two/module.yaml": `name: two\ntitle: Two\ndescription: Two.\n${agent("2")}`, "modules/two/agents/bot/AGENTS.md": "Hi." });
  const scratch = temp("scratch-");
  expect(portLocalModules(instance, scratch, OFFICIAL).map((m) => m.state)).toEqual(["ported"]);
  const two = Bun.YAML.parse(readFileSync(join(scratch, "modules/two/manifest.yaml"), "utf8")) as { routines: Record<string, { schedules: { schedule: string; label: string }[] }> };
  expect(two.routines["bot-check-in"]?.schedules[0]).toMatchObject({ schedule: expect.stringMatching(/^\d+ \*\/2 \* \* \*$/), label: "every 2 hours" });
  // A module's own routine of that name stands for the heartbeat, whatever its value.
  const own = temp("inst-");
  write(own, { "modules/own/module.yaml": `name: own\ntitle: Own\ndescription: Own.\n${agent("5")}routines:\n  bot-check-in:\n    title: Check in\n    agent: bot\n    description: Check in.\n    schedules:\n      - { schedule: "0 9 * * *" }\n`, "modules/own/agents/bot/AGENTS.md": "Hi." });
  expect(portLocalModules(own, temp("scratch-"), OFFICIAL).map((m) => m.state)).toEqual(["ported"]);
  const odd = temp("inst-");
  write(odd, { "modules/odd/module.yaml": `name: odd\ntitle: Odd\ndescription: Odd.\n${agent("5")}`, "modules/odd/agents/bot/AGENTS.md": "Hi." });
  const oddScratch = temp("scratch-");
  expect(portLocalModules(odd, oddScratch, OFFICIAL).map((m) => m.state)).toEqual(["needs_agent"]);
  // Its manifest carries the marker where the loader reads it, so it is refused until a person writes the schedule.
  const w = await world({ parts: { cutover: cutoverPart } });
  cleanups.push(() => w.close());
  await w.agent("chief-of-staff");
  const run = temp("run-");
  await loadModules(w.core.store, w.ws, { official: temp("official-"), local: join(oddScratch, "modules") }, { settings: { get: () => undefined }, bundles: { lib: run, out: join(run, "bundles"), sdk: join(run, "sdk.js"), builder: join(run, "bundle.ts") }, sandbox: { unavailable: "no worker" }, decl: { seed: seedDefault, timezone: "UTC", now: () => new Date() } });
  const [row] = await w.q("select state, why from core.modules where workspace_id = $1 and name = 'odd'", [w.ws]);
  expect(row?.state).toBe("refused");
  expect(String(row?.why)).toContain("routines.bot-check-in.schedules.0.schedule: unfinished port step");
});

test("legacy's plain-English schedules become the cron lines legacy ran; one cron can't say needs an agent", async () => {
  const instance = temp("inst-");
  const mod = (name: string, schedules: string) =>
    `name: ${name}\ntitle: T\ndescription: T.\nagents:\n  ${name}-bot:\n    name: Bot\n    title: A bot.\n    description: A bot.\nroutines:\n  tick:\n    title: Tick\n    agent: ${name}-bot\n    description: Tick.\n    schedules:\n${schedules}`;
  write(instance, {
    "modules/clock/module.yaml": mod("clock", "      - { schedule: every Monday at 9:15, timezone: Asia/Dubai, label: weekly }\n      - { cron: every Tuesday at 9:15, timezone: Asia/Dubai }\n      - { schedule: 'every Friday at 5:30, 12:00 and 16:00', timezone: Asia/Dubai, label: '' }\n"),
    "modules/clock/agents/clock-bot/AGENTS.md": "Hi.",
    "modules/odd/module.yaml": mod("odd", "      - { schedule: every other day at 9 }\n"),
    "modules/odd/agents/odd-bot/AGENTS.md": "Hi.",
  });
  const scratch = temp("scratch-");
  expect(portLocalModules(instance, scratch, OFFICIAL).map((m) => [m.module, m.state])).toEqual([["clock", "ported"], ["odd", "needs_agent"]]);
  const clock = Bun.YAML.parse(readFileSync(join(scratch, "modules/clock/manifest.yaml"), "utf8")) as { routines: { tick: { schedules: unknown[] } } };
  expect(clock.routines.tick.schedules).toEqual([
    { schedule: "15 9 * * 1", timezone: "Asia/Dubai", label: "weekly" },
    { schedule: "15 9 * * 2", timezone: "Asia/Dubai" },
    { schedule: "30 5 * * 5", timezone: "Asia/Dubai", label: "schedule-3#1" },
    { schedule: "0 12,16 * * 5", timezone: "Asia/Dubai", label: "schedule-3#2" },
  ]);
  // The converted module loads in the core: its routine's lines are one zone, and none fire together.
  rmSync(join(scratch, "modules/odd"), { recursive: true });
  const w = await world({ parts: { cutover: cutoverPart } });
  cleanups.push(() => w.close());
  await w.agent("chief-of-staff");
  const run = temp("run-");
  await loadModules(w.core.store, w.ws, { official: temp("official-"), local: join(scratch, "modules") }, { settings: { get: () => undefined }, bundles: { lib: run, out: join(run, "bundles"), sdk: join(run, "sdk.js"), builder: join(run, "bundle.ts") }, sandbox: { unavailable: "no worker" }, decl: { seed: seedDefault, timezone: "UTC", now: () => new Date() } });
  expect(await w.q("select name, state, why from core.modules where workspace_id = $1 and name = 'clock'", [w.ws])).toEqual([{ name: "clock", state: "loaded", why: null }]);
  expect((await w.q("select cron from core.schedules where workspace_id = $1 and module = 'clock' order by key", [w.ws])).map((r) => r.cron)).toEqual(["15 9 * * 1", "15 9 * * 2", "30 5 * * 5", "0 12,16 * * 5"]);
});

test("an apps.yaml app a hand-ported manifest doesn't declare makes the module need an agent", () => {
  const instance = temp("inst-");
  write(instance, { ...LEGACY, "modules/digest/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: digest\ntitle: Digest\ndescription: Ported by hand, without its app.\n" });
  const digest = portLocalModules(instance, temp("scratch-"), OFFICIAL).find((m) => m.module === "digest");
  expect(digest).toMatchObject({ state: "needs_agent", written: false });
  expect(digest?.findings.map((f) => f.message)).toEqual(["apps.yaml declares digest, which the hand-ported manifest.yaml does not"]);
});

test("the local modules' task is filed after the tasks step, which keeps legacy task numbers", () => {
  const final = STEPS.filter((s) => s.stage === "final").map((s) => s.name);
  for (const n of ["local_modules", "agents", "tasks", "local_modules_task"]) expect(final).toContain(n);
  expect(final.indexOf("local_modules")).toBeLessThan(final.indexOf("agents"));
  expect(final.indexOf("local_modules_task")).toBeGreaterThan(final.indexOf("tasks"));
});
