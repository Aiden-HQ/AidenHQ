import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPinDrift } from "../../src/lifecycle/index.ts";
import { codePart } from "../../src/code/index.ts";
import type { TaskId } from "../../src/kinds/index.ts";
import { applyLibrary, changeRefusal, codeHostFor, codePush, filesOf, gitCache, LibraryArgs, launcherClient, localCodeHost, openPrFacts, proposalRefusal, routineModule } from "../../src/sandbox/index.ts";
import { comment, createAgent, grant, type AttemptCtx, type IncidentPort } from "../../src/work/index.ts";
import type { WriteRecord } from "../../src/writes/index.ts";
import { world, type World } from "../fixture.ts";
import { until } from "../until.ts";


// An agent's skill, skill-list and routine changes become the files of the local `library` module, which then pass the same
// checks any module proposal does.

const SKILL = "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n";
const args = (changes: unknown[]) => LibraryArgs.parse({ changes, why: "the owner corrected me twice (#4, #9)" });
const caller = { key: "ui-reviewer", module: "design" };

test("a skill, the skill list and a routine make a manifest the module checks accept", () => {
  const built = applyLibrary(undefined, caller, args([
    { kind: "skill", name: "owner-taste", text: SKILL },
    { kind: "skills", add: ["library.owner-taste"] },
    { kind: "routine_def", key: "taste-review", routine: { title: "Taste review", description: "Read the taste skill and report.", schedules: [{ schedule: "0 9 * * 1-5" }] } },
  ]));
  if ("kind" in built) throw new Error(built.why);
  expect(Object.keys(built.files).sort()).toEqual(["manifest.yaml", "skills/owner-taste/SKILL.md"]);
  const manifest = Bun.YAML.parse(built.files["manifest.yaml"] ?? "") as Record<string, unknown>;
  expect(manifest).toMatchObject({ name: "library", requires: ["design"], agent_skills: { "ui-reviewer": ["library.owner-taste"] }, routines: { "ui-reviewer-taste-review": { agent: "ui-reviewer" } } });
  expect(proposalRefusal({ name: "library", base: "a".repeat(40), files: built.files, plan: built.plan })).toBeUndefined();
  // A second change builds on the first: the list drops one skill, the routine goes.
  const next = applyLibrary(built.files, caller, args([{ kind: "skills", remove: ["library.owner-taste"] }, { kind: "routine_def", key: "taste-review", delete: true }]));
  if ("kind" in next) throw new Error(next.why);
  expect(Bun.YAML.parse(next.files["manifest.yaml"] ?? "")).toEqual({ protocol: 2, version: "1.0.0", core: "^2.0.0", name: "library", title: "Library", description: "The agents' own skills and routines.", requires: ["design"] });
});

test("a library an older kernel wrote (a module API range this one refuses) takes this kernel's header on its next change", () => {
  const stale = { "manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: library\ntitle: library\ndescription: The agents' own skills.\n", "skills/owner-taste/SKILL.md": SKILL };
  expect(proposalRefusal({ name: "library", base: "a".repeat(40), files: stale, plan: "p" })?.why).toContain("set `core: ^2.0.0`");
  const built = applyLibrary(stale, caller, args([{ kind: "skills", add: ["library.owner-taste"] }]));
  if ("kind" in built) throw new Error(built.why);
  expect(Bun.YAML.parse(built.files["manifest.yaml"] ?? "")).toMatchObject({ core: "^2.0.0", title: "library", agent_skills: { "ui-reviewer": ["library.owner-taste"] } });
  expect(proposalRefusal({ name: "library", base: "a".repeat(40), files: built.files, plan: built.plan })).toBeUndefined();
  // A version and a range that still fit this kernel are the library's own and stay.
  const kept = applyLibrary({ ...stale, "manifest.yaml": stale["manifest.yaml"].replace("version: 1.0.0", "version: 1.4.0").replace("core: ^1.0.0", "core: ^2.0.0 || ^3.0.0") }, caller, args([{ kind: "skills", add: ["library.owner-taste"] }]));
  if ("kind" in kept) throw new Error(kept.why);
  expect(Bun.YAML.parse(kept.files["manifest.yaml"] ?? "")).toMatchObject({ version: "1.4.0", core: "^2.0.0 || ^3.0.0" });
  // A prerelease version is the library's own; a range for a newer major stays, so the change is refused saying so.
  const newer = applyLibrary({ ...stale, "manifest.yaml": stale["manifest.yaml"].replace("version: 1.0.0", "version: 1.4.0-beta.1").replace("core: ^1.0.0", "core: ^3.0.0") }, caller, args([{ kind: "skills", add: ["library.owner-taste"] }]));
  if ("kind" in newer) throw new Error(newer.why);
  expect(Bun.YAML.parse(newer.files["manifest.yaml"] ?? "")).toMatchObject({ version: "1.4.0-beta.1", core: "^3.0.0" });
  expect(proposalRefusal({ name: "library", base: "a".repeat(40), files: newer.files, plan: newer.plan })?.why).toContain("update AidenHQ");
});

test("a routine key with `_` (the seed compile's shape) is accepted, and another agent's is still theirs", () => {
  const built = applyLibrary(undefined, caller, args([{ kind: "routine_def", key: "improve_note", routine: { title: "Improve note", description: "Read the taste skill and add a line.", schedules: [{ schedule: "0 9 * * 1" }] } }]));
  if ("kind" in built) throw new Error(built.why);
  expect(Bun.YAML.parse(built.files["manifest.yaml"] ?? "")).toMatchObject({ routines: { "ui-reviewer-improve_note": { agent: "ui-reviewer" } } });
  expect(proposalRefusal({ name: "library", base: "a".repeat(40), files: built.files, plan: built.plan })).toBeUndefined();
  const held = applyLibrary({ ...built.files, "manifest.yaml": (built.files["manifest.yaml"] ?? "").replace("agent: ui-reviewer", "agent: other") }, caller, args([{ kind: "routine_def", key: "improve_note", routine: { title: "Y", description: "d" } }]));
  expect("kind" in held && held.code).toBe("bad_routine");
});

test("only the caller's own key, a skill the library has and a valid skill file pass", () => {
  const refused = (changes: unknown[], files?: Record<string, string>) => {
    const r = applyLibrary(files, caller, args(changes));
    return "kind" in r ? r.code : "built";
  };
  expect(refused([{ kind: "skills", agent: "someone-else", add: ["library.a"] }])).toBe("not_yourself");
  expect(refused([{ kind: "skills", add: ["library.ghost"] }])).toBe("bad_skills");
  expect(refused([{ kind: "skills", add: ["design.ui-review"] }])).toBe("bad_skills");
  expect(refused([{ kind: "skill", name: "n", text: "no frontmatter" }])).toBe("bad_skill");
  expect(refused([{ kind: "skill", name: "n", text: "---\ndescription: [unclosed\n---\nbody" }])).toBe("bad_skill");
  const exec = [{ path: "manifest.yaml", mode: "100755", bytes: Buffer.from("x") }];
  expect(filesOf(exec)).toMatchObject({ code: "library_unreadable" });
  expect(filesOf([{ path: "a.bin", mode: "100644", bytes: Buffer.from([0xff, 0xfe, 0x00]) }])).toMatchObject({ code: "library_unreadable" });
  expect(refused([{ kind: "routine_def", key: "gone", delete: true }])).toBe("bad_routine");
  // A routine another agent holds is theirs.
  const held = applyLibrary(undefined, { key: "other", module: null }, args([{ kind: "routine_def", key: "x", routine: { title: "X", description: "d" } }]));
  if ("kind" in held) throw new Error(held.why);
  const clash = applyLibrary({ ...held.files, "manifest.yaml": (held.files["manifest.yaml"] ?? "").replace("other-x", "ui-reviewer-x").replace("agent: other", "agent: other") }, caller, args([{ kind: "routine_def", key: "x", routine: { title: "Y", description: "d" } }]));
  expect("kind" in clash && clash.code).toBe("bad_routine");
});

test("a routine the caller's own module declares is edited there, not duplicated in the library", () => {
  // The seeded "Improve <name>": the agent's local module `design` declares `<key>-improve_note`, so the change targets it.
  const caller = { key: "ui-reviewer", module: "design" };
  const designManifest = "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: design\ntitle: Design\ndescription: Design module\nagents:\n  ui-reviewer: { name: UI Reviewer, description: d }\nroutines:\n  ui-reviewer-improve_note: { title: Improve UI Reviewer, agent: ui-reviewer, description: d, schedules: [{ schedule: '0 9 * * 1' }] }\n";
  expect(routineModule(caller, "improve_note", designManifest)).toBe("design");
  // A key the module does not declare is a new library routine.
  expect(routineModule(caller, "improve", designManifest)).toBe("library");
  // A caller with no local module, or the library module itself, always lands in the library.
  expect(routineModule({ key: "ui-reviewer", module: null }, "improve_note", designManifest)).toBe("library");
  expect(routineModule({ key: "ui-reviewer", module: "library" }, "improve_note", designManifest)).toBe("library");
  const built = applyLibrary({ "manifest.yaml": designManifest }, caller, args([{ kind: "routine_def", key: "improve_note", routine: { title: "Improve UI Reviewer", description: "Read the taste skill.", schedules: [{ schedule: "0 20 * * 1" }] } }]), "design");
  if ("kind" in built) throw new Error(built.why);
  const manifest = Bun.YAML.parse(built.files["manifest.yaml"] ?? "") as Record<string, unknown>;
  expect(manifest).toMatchObject({ name: "design", routines: { "ui-reviewer-improve_note": { agent: "ui-reviewer", description: "Read the taste skill." } } });
  // The routine stays in `design`: the library's own `requires` list is not written into it (the module is its own requirement).
  expect(manifest).not.toHaveProperty("agent_skills");
  expect(proposalRefusal({ name: "design", base: "a".repeat(40), files: built.files, plan: built.plan })).toBeUndefined();
  // A module that lists a library skill (agent_skills) is not held to the library's own skill folder when its routine is edited.
  const listed = applyLibrary({ "manifest.yaml": designManifest.replace("agents:\n", "agent_skills:\n  ui-reviewer: [library.owner-taste]\nagents:\n") }, caller, args([{ kind: "routine_def", key: "improve_note", routine: { title: "Improve UI Reviewer", description: "d" } }]), "design");
  if ("kind" in listed) throw new Error(listed.why);
  expect(Bun.YAML.parse(listed.files["manifest.yaml"] ?? "")).toMatchObject({ agent_skills: { "ui-reviewer": ["library.owner-taste"] } });
  // A skill change still belongs to the library: it is refused against `design`.
  const wrongModule = applyLibrary({ "manifest.yaml": designManifest }, caller, args([{ kind: "skill", name: "owner-taste", text: SKILL }]), "design");
  expect("kind" in wrongModule && wrongModule.code).toBe("bad_module");
  // A module with no manifest yet (no folder) declares nothing: a routine keyed for the caller is a new library routine.
  expect(routineModule(caller, "improve_note", undefined)).toBe("library");
  // A manifest that is not YAML is refused, never sent to the library (a duplicate there, and the original left behind).
  const broken = routineModule(caller, "improve_note", "name: [unclosed");
  expect(typeof broken !== "string" && broken.code).toBe("bad_module");
});

test("a library manifest written before manifests named their version gets the header on its next change", () => {
  const old = { "manifest.yaml": "protocol: 2\nname: library\ntitle: Library\ndescription: The agents' own skills and routines.\n" };
  const next = applyLibrary(old, caller, args([{ kind: "skill", name: "owner-taste", text: SKILL }]));
  if ("kind" in next) throw new Error(next.why);
  expect(Bun.YAML.parse(next.files["manifest.yaml"] ?? "")).toMatchObject({ protocol: 2, version: "1.0.0", core: "^2.0.0", name: "library" });
  expect(proposalRefusal({ name: "library", base: "a".repeat(40), files: next.files, plan: next.plan })).toBeUndefined();
});

// The library module and the local-module pin run over a bare instance repo on the local code host: a seed commit holding
// `files`, a launcher that answers no runs, and a world whose code part reviews with `review`.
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

/** A bare instance repo (`VERSION` plus `files`) under a fresh temp dir, with the local code host over it. */
async function instanceRepo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "lib-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const seed = join(dir, "seed");
  await git(dir, "init", "-q", "-b", "main", seed);
  await Bun.write(join(seed, "VERSION"), "v0\n");
  for (const [path, text] of Object.entries(files)) await Bun.write(join(seed, path), text);
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", "base");
  const inst = join(remotes, "instance.git");
  await git(dir, "clone", "-q", "--bare", seed, inst);
  return { dir, remotes, inst, base: await git(dir, "--git-dir", inst, "rev-parse", "main") };
}

async function rig(opts: { files?: Record<string, string>; review?: (r: { write: WriteRecord }) => Promise<{ decision: "approve"; reason: string }>; holderTools?: string[] } = {}) {
  const { dir, remotes, inst, base } = await instanceRepo(opts.files ?? {});
  const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/runs" ? Response.json([]) : new Response("{}", { status: 503 })) });
  cleanup.push(() => void server.stop(true));
  const codeHost = codeHostFor({ local: localCodeHost(remotes) });
  const scope = { listed: (repo: string) => repo.startsWith("local/"), agentsOrgs: () => [] };
  const publish = { instanceRepo: () => "local/instance", productRepo: () => undefined, platform: () => false, securityPrs: () => undefined, holderTools: () => opts.holderTools ?? [] };
  const x = await world({
    parts: { code: codePart },
    review: opts.review ?? (async () => ({ decision: "approve", reason: "test" })),
    sandbox: { launcher: { url: `http://127.0.0.1:${server.port}`, key: () => "k", boxUrl: "http://10.231.10.1:8200" }, codeHost, dataDir: dir, scope, publish, price: () => "unlisted", openrouterKey: () => undefined, image: () => "img", backstopMs: 60_000 },
  });
  w = x;
  const exec = (pin: (name: string, sha: string, current?: () => Promise<boolean>) => Promise<string | undefined>) =>
    codePush({ store: x.core.store, git: gitCache(dir, codeHost), codeHost, launcher: launcherClient({ url: `http://127.0.0.1:${server.port}`, key: () => "k" }), facts: openPrFacts(codeHost), scope: { ...scope, ...publish }, pin }).executor;
  return { x, dir, inst, base, exec };
}

test("a library change already landed is pinned when executed again or read by status", async () => {
  const r = await rig({ holderTools: ["security.finding_verdict"] });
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
  const r = await rig({ files: { "modules/library/manifest.yaml": "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: library\ntitle: library\ndescription: The agents' own skills.\n", "modules/library/skills/owner-taste/SKILL.md": skill } });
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
  const { dir, remotes } = await instanceRepo({});
  const caches = [0, 1].map(() => gitCache(dir, codeHostFor({ local: localCodeHost(remotes) })));
  const fetched = await Promise.all(Array.from({ length: 12 }, (_, i) => caches[i % 2]!.fetch("local/instance")));
  expect(fetched.every((f) => f.defaultBranch === "main")).toBe(true);
});

test("a pin change refuses a binary diff: the review reads text only", () => {
  const binary = "diff --git a/modules/notes/bin.dat b/modules/notes/bin.dat\nnew file mode 100644\nindex 0000000..1111111\nGIT binary patch\nliteral 4\nLcmZ?wbhEHbRA\n\n";
  expect(changeRefusal({ cut: false, diff: binary, declared: new Set() })).toMatchObject({ kind: "refused", code: "binary_in_review" });
  expect(changeRefusal({ cut: false, diff: "--- a/x\n+++ b/x\n+text\n", declared: new Set() })).toBeUndefined();
});

const MANIFEST = "protocol: 2\nversion: 1.0.0\ncore: ^2.0.0\nname: notes\ntitle: Notes\ndescription: The agents' notes.\nagents:\n  scribe: { name: Scribe, description: Keeps the notes. }\n";
const NOTE_SKILL = (body: string) => `---\nname: tidy\ndescription: How notes are kept.\n---\n${body}\n`;

test("a direct commit to a loaded local module is a fleet task until the Steward's reviewed pin, whose review reads that commit's diff, catches up", async () => {
  const reviewed: WriteRecord[] = [];
  const r = await rig({
    files: { "modules/notes/manifest.yaml": MANIFEST, "modules/notes/skills/tidy/SKILL.md": NOTE_SKILL("Keep notes short.") },
    review: async ({ write }) => (reviewed.push(write), { decision: "approve", reason: "test" }),
  });
  const { x, dir, inst, base } = r;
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
  await Bun.write(join(clone, "modules/notes/skills/tidy/SKILL.md"), NOTE_SKILL("Keep notes short. Date every entry."));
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
  const exec = r.exec(pin);
  expect(await exec.execute({ ws: x.ws, writeId: row.id, connection: "code", tool: "pin_module", args: row.args, effectKey: `${row.effect_key}-again` })).toMatchObject({ outcome: "delivered", result: { module: "notes", commit: tip } });
  expect(pins).toEqual([["notes", tip]]);

  // The pin caught up: the task closes itself, and there is nothing left to pin.
  await check();
  expect((await tasks()).map((t) => t.status)).toEqual(["done"]);
}, 90_000);
