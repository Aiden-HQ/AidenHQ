import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkPinDrift } from "../../src/lifecycle/index.ts";
import { codePart } from "../../src/code/index.ts";
import { AgentId, type TaskId } from "../../src/kinds/index.ts";
import { devSandbox } from "../../src/modhost/index.ts";
import { codeHostFor, codePush, gitCache, localCodeHost, openPrFacts } from "../../src/sandbox/index.ts";
import { grant } from "../grant.ts";
import { comment, createAgent, type AttemptCtx, type IncidentPort } from "../../src/work/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { world, type World } from "../fixture.ts";
import { hostWorld, type HostWorld } from "../modhost-world.ts";
import { instanceWorld } from "../instance-world.ts";
import { until } from "../until.ts";


// An agent's skill, skill-list and routine changes become the files of the local `library` module, which then pass the same
// checks any module proposal does.

const SKILL = "---\nname: owner-taste\ndescription: What the owner likes.\n---\nPrefer calm colours.\n";

const ADD_SKILL = { kind: "skills", add: ["library.owner-taste"] };
const LIBRARY_HEAD = "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: library\ntitle: Library\ndescription: The agents' own skills and routines.\n";
const BARE_LIBRARY = `${LIBRARY_HEAD}routines:\n  inbox-cleanup-2h-weekdays:\n    title: Inbox cleanup\n    agent: ui-reviewer\n    description: Old description\n    schedules:\n      - schedule: '0 9 * * 1-5'\n`;
const DESIGN = "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: design\ntitle: Design\ndescription: Design module\nagents:\n  ui-reviewer: { name: UI Reviewer, description: d }\nroutines:\n  ui-reviewer-improve_note: { title: Improve UI Reviewer, agent: ui-reviewer, description: d, schedules: [{ schedule: '0 9 * * 1' }] }\n";
const STALE = "protocol: 2\nversion: 1.0.0\ncore: ^1.0.0\nname: library\ntitle: library\ndescription: The agents' own skills.\n";

/**
 * A rig whose instance repo holds `files`, and an agent (`ui-reviewer`, of local module `module`) granted `library_change`: `change`
 * is that agent's call on a fresh task, what the tool answers, and `at` reads the instance's main afterwards.
 */
async function libraryRig(o: { files?: Record<string, string | Uint8Array>; module?: string | null; key?: string; exec?: string[] } = {}) {
  const r = await rig({ ...(o.files ? { files: o.files } : {}), ...(o.exec ? { exec: o.exec } : {}) });
  const key = o.key ?? "ui-reviewer";
  const agent = await r.x.agent(key);
  if (o.module) await r.x.db.owner.pool.query("update core.agents set module = $2 where id = $1", [agent, o.module]);
  await r.x.tx((x) => grant(x, agent, "code", "library_change"));
  let call: { task: TaskId; changes: unknown[]; done(v: { kind: string; why?: string; code?: string }): void } | undefined;
  r.x.bodies.set(agent, async (ctx: AttemptCtx) => {
    const c = call;
    if (!c || ctx.task !== c.task) return {};
    call = undefined;
    c.done(await ctx.tool("lib", { connection: "code", tool: "library_change", args: { changes: c.changes, why: "the owner corrected me twice (#4, #9)" } }) as never);
    return {};
  });
  const change = async (...changes: unknown[]) => {
    const task = await r.x.task(agent);
    await r.x.settled(task);
    let answer: { kind: string; why?: string; code?: string } | undefined;
    call = { task, changes, done: (v) => void (answer = v) };
    await r.x.tx((x) => comment(x, task, { body: "push", by: r.x.owner }));
    return await until("the library change answers", async () => answer, 30_000);
  };
  const at = (path: string) => git(r.dir, "--git-dir", r.inst, "show", `main:${path}`);
  const manifest = async (module = "library") => Bun.YAML.parse(await at(`modules/${module}/manifest.yaml`)) as Record<string, unknown>;
  const tree = async (module = "library") => (await git(r.dir, "--git-dir", r.inst, "ls-tree", "-r", "--name-only", "main", `modules/${module}`)).split("\n").sort();
  return { ...r, agent, change, at, manifest, tree };
}
const refusal = (r: { kind: string; code?: string }) => (r.kind === "ok" ? "ok" : (r.code ?? r.kind));

test("a skill, the skill list and a routine land as a library the module checks accept; a second change builds on it", async () => {
  const r = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": DESIGN } });
  const first = await r.change(
    { kind: "skill", name: "owner-taste", text: SKILL },
    ADD_SKILL,
    { kind: "routine_def", key: "taste-review", routine: { title: "Taste review", description: "Read the taste skill and report.", schedules: [{ schedule: "0 9 * * 1-5" }] } },
  );
  expect(first.kind).toBe("ok");
  expect(await r.tree()).toEqual(expect.arrayContaining(["modules/library/manifest.yaml", "modules/library/skills/owner-taste/SKILL.md"]));
  expect(await r.manifest()).toMatchObject({ name: "library", requires: ["design"], agent_skills: { "ui-reviewer": ["library.owner-taste"] }, routines: { "ui-reviewer-taste-review": { agent: "ui-reviewer" } } });
  // The list drops the skill, the routine goes.
  expect((await r.change({ kind: "skills", remove: ["library.owner-taste"] }, { kind: "routine_def", key: "taste-review", delete: true })).kind).toBe("ok");
  expect(await r.manifest()).toEqual({ protocol: 2, version: "1.0.0", core: "^3.0.0", name: "library", title: "Library", description: "The agents' own skills and routines.", requires: ["design"] });
}, 90_000);

// 2026-12-10: the library an older kernel wrote said `core: ^1.0.0`; the header is the kernel's, the version and a range that fit are the library's.
const headers: { title: string; manifest: string; then: Record<string, unknown> | string }[] = [
  { title: "a version and a range that still fit this kernel stay", manifest: STALE.replace("core: ^1.0.0", "core: ^3.0.0 || ^4.0.0").replace("version: 1.0.0", "version: 1.4.0"), then: { version: "1.4.0", core: "^3.0.0 || ^4.0.0" } },
  { title: "a range for a newer major stays, so the change is refused saying to update", manifest: STALE.replace("core: ^1.0.0", "core: ^4.0.0").replace("version: 1.0.0", "version: 1.4.0-beta.1"), then: "update AidenHQ" },
  { title: "a manifest written before manifests named their version gets the header", manifest: "protocol: 2\nname: library\ntitle: Library\ndescription: The agents' own skills and routines.\n", then: { protocol: 2, version: "1.0.0", core: "^3.0.0", name: "library" } },
];
for (const h of headers) {
  test(`a library an older kernel wrote: ${h.title}`, async () => {
    const r = await libraryRig({ files: { "modules/library/manifest.yaml": h.manifest, "modules/library/skills/owner-taste/SKILL.md": SKILL } });
    const out = await r.change(ADD_SKILL);
    if (typeof h.then === "string") {
      expect(refusal(out)).not.toBe("ok");
      expect(out.why).toContain(h.then);
    } else {
      expect(out.kind).toBe("ok");
      expect(await r.manifest()).toMatchObject(h.then);
    }
  }, 60_000);
}

test("a legacy-only library ports its module.yaml into a protocol 2 manifest, and refuses a legacy routine the schema cannot express", async () => {
  const legacy = "name: library\ntitle: Library\ndescription: The agents' own skills and routines.\nroutines:\n  review-sweep:\n    title: Sweep\n    agent: ui-reviewer\n    description: Sweep, then close this task.\n    schedules:\n      - cron: '0 9 * * *'\n        label: morning\n  review-daily:\n    title: Daily\n    agent: ui-reviewer\n    description: Read the notes, then close this task.\n    schedules:\n      - schedule: every day at 10am\n        timezone: null\n        label: null\n  review-none:\n    title: No schedule\n    agent: ui-reviewer\n    description: Read only on an event.\n    schedules: null\n";
  const r = await libraryRig({ files: { "modules/library/module.yaml": legacy } });
  const ok = await r.change({ kind: "skill", name: "owner-taste", text: SKILL }, ADD_SKILL);
  expect(ok.kind).toBe("ok");
  expect(await r.manifest()).toMatchObject({
    protocol: 2,
    version: "1.0.0",
    core: "^3.0.0",
    name: "library",
    title: "Library",
    description: "The agents' own skills and routines.",
    routines: {
      "review-sweep": { title: "Sweep", agent: "ui-reviewer", description: "Sweep, then close this task.", schedules: [{ schedule: "0 9 * * *", label: "morning" }] },
      "review-daily": { title: "Daily", agent: "ui-reviewer", description: "Read the notes, then close this task.", schedules: [{ schedule: "0 10 * * *" }] },
      "review-none": { title: "No schedule", agent: "ui-reviewer", description: "Read only on an event." },
    },
    agent_skills: { "ui-reviewer": ["library.owner-taste"] },
  });
  expect(await r.tree()).toEqual(["modules/library/PLAN.md", "modules/library/manifest.yaml", "modules/library/skills/owner-taste/SKILL.md"]);

  const bad = await libraryRig({ files: { "modules/library/module.yaml": legacy.replace("    schedules:\n", "    wake: live\n    schedules:\n") } });
  const out = await bad.change({ kind: "skill", name: "owner-taste", text: SKILL }, ADD_SKILL);
  expect(refusal(out)).toBe("bad_library");
  expect(out.why).toContain("review-sweep");
  expect(out.why).toContain("wake");
  expect(await bad.tree()).toEqual(["modules/library/module.yaml"]);
}, 90_000);

test("an empty library change is refused with bad_args when the library already has a manifest, and changes nothing", async () => {
  const r = await libraryRig({ files: { "modules/library/manifest.yaml": LIBRARY_HEAD } });
  const before = await r.at("modules/library/manifest.yaml");
  const out = await r.change();
  expect(refusal(out)).toBe("bad_args");
  expect(await r.at("modules/library/manifest.yaml")).toBe(before);
  expect(await r.tree()).toEqual(["modules/library/manifest.yaml"]);
}, 60_000);

test("a routine key with `_` is accepted, and another agent's routine under the same key is still theirs", async () => {
  const r = await libraryRig();
  const routine = { kind: "routine_def", key: "improve_note", routine: { title: "Improve note", description: "Read the taste skill and add a line.", schedules: [{ schedule: "0 9 * * 1" }] } };
  expect((await r.change(routine)).kind).toBe("ok");
  expect(await r.manifest()).toMatchObject({ routines: { "ui-reviewer-improve_note": { agent: "ui-reviewer" } } });
  const mine = await r.at("modules/library/manifest.yaml");
  const held = await libraryRig({ files: { "modules/library/manifest.yaml": mine.replace("agent: ui-reviewer", "agent: other") } });
  expect(refusal(await held.change({ ...routine, routine: { title: "Y", description: "d" } }))).toBe("bad_routine");
}, 90_000);

test("an existing bare library routine owned by the caller is edited in place, while a new key is still prefixed", async () => {
  const r = await libraryRig({ files: { "modules/library/manifest.yaml": BARE_LIBRARY } });
  const out = await r.change(
    { kind: "routine_def", key: "inbox-cleanup-2h-weekdays", routine: { title: "Inbox cleanup", description: "Use the new brief.", schedules: [{ schedule: "30 8 * * 1-5" }] } },
    { kind: "routine_def", key: "weekly-digest", routine: { title: "Weekly digest", description: "Send the weekly digest.", schedules: [{ schedule: "0 9 * * 1" }] } },
  );
  expect(out.kind).toBe("ok");
  expect(await r.manifest()).toMatchObject({
    routines: {
      "inbox-cleanup-2h-weekdays": { title: "Inbox cleanup", agent: "ui-reviewer", description: "Use the new brief.", schedules: [{ schedule: "30 8 * * 1-5" }] },
      "ui-reviewer-weekly-digest": { title: "Weekly digest", agent: "ui-reviewer", description: "Send the weekly digest.", schedules: [{ schedule: "0 9 * * 1" }] },
    },
  });
  expect(await r.at("modules/library/manifest.yaml")).not.toContain("ui-reviewer-inbox-cleanup-2h-weekdays");
}, 90_000);

test("an existing legacy library routine wins routine routing over the caller module's prefixed one", async () => {
  const library = `name: library
description: The agents' own skills and routines.
routines:
  improve_note:
    title: Improve note
    agent: ui-reviewer
    description: Old description
    schedules:
      - schedule: '0 9 * * 1'
`;
  const r = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": DESIGN, "modules/library/module.yaml": library } });
  const out = await r.change({ kind: "routine_def", key: "improve_note", routine: { title: "Improve note", description: "Library description moved.", schedules: [{ schedule: "0 20 * * 1" }] } });
  expect(out.kind).toBe("ok");
  // The legacy library is migrated and its routine edited in place; the caller module keeps its own routine.
  expect(await r.manifest()).toMatchObject({ routines: { improve_note: { description: "Library description moved.", schedules: [{ schedule: "0 20 * * 1" }] } } });
  expect(await r.manifest("design")).toMatchObject({ routines: { "ui-reviewer-improve_note": { description: "d" } } });
  expect(await r.tree()).toEqual(["modules/library/PLAN.md", "modules/library/manifest.yaml"]);
}, 90_000);

test("an existing bare library routine with a long key is edited in place", async () => {
  const key = "inbox-cleanup-2h-weekdays-daily-follow-up";
  const manifest = `${LIBRARY_HEAD}routines:\n  ${key}:\n    title: Inbox cleanup\n    agent: ui-reviewer\n    description: Old description\n    schedules:\n      - schedule: '0 9 * * 1-5'\n`;
  const r = await libraryRig({ files: { "modules/library/manifest.yaml": manifest } });
  const out = await r.change({ kind: "routine_def", key, routine: { title: "Inbox cleanup", description: "Use the new brief.", schedules: [{ schedule: "0 9 * * 1-5" }] } });
  expect(out.kind).toBe("ok");
  expect(await r.manifest()).toMatchObject({ routines: { [key]: { agent: "ui-reviewer", description: "Use the new brief." } } });
  expect(await r.at("modules/library/manifest.yaml")).not.toContain(`ui-reviewer-${key}`);
}, 90_000);

test("a new routine key longer than 40 characters is refused", async () => {
  const r = await libraryRig();
  const out = await r.change({ kind: "routine_def", key: "x".repeat(41), routine: { title: "Long key", description: "d", schedules: [{ schedule: "0 9 * * 1" }] } });
  expect(refusal(out)).toBe("bad_args");
  await expect(r.tree()).resolves.toEqual([""]);
}, 60_000);

test("an existing bare library routine not owned by the caller is refused without changing the manifest", async () => {
  const foreign = await libraryRig({ files: { "modules/library/manifest.yaml": BARE_LIBRARY.replace("agent: ui-reviewer", "agent: inbox-agent") } });
  const before = await foreign.at("modules/library/manifest.yaml");
  const out = await foreign.change({ kind: "routine_def", key: "inbox-cleanup-2h-weekdays", routine: { title: "Inbox cleanup", description: "Change it.", schedules: [{ schedule: "0 9 * * 1-5" }] } });
  expect(refusal(out)).toBe("bad_routine");
  expect(out.why).toContain("inbox-agent");
  expect(await foreign.at("modules/library/manifest.yaml")).toBe(before);
  expect(before).not.toContain("ui-reviewer-inbox-cleanup-2h-weekdays");

  const malformed = await libraryRig({ files: { "modules/library/manifest.yaml": `${LIBRARY_HEAD}routines:\n  inbox-cleanup-2h-weekdays: null\n` } });
  const was = await malformed.at("modules/library/manifest.yaml");
  const bad = await malformed.change({ kind: "routine_def", key: "inbox-cleanup-2h-weekdays", routine: { title: "Inbox cleanup", description: "Change it.", schedules: [{ schedule: "0 9 * * 1-5" }] } });
  expect(refusal(bad)).toBe("bad_routine");
  expect(await malformed.at("modules/library/manifest.yaml")).toBe(was);
  expect(was).not.toContain("ui-reviewer-inbox-cleanup-2h-weekdays");
}, 120_000);

test("a bare library key wins over the caller module's prefixed routine, and the module routine stays addressable by its full key", async () => {
  const libraryManifest = `${LIBRARY_HEAD}routines:\n  improve_note:\n    title: Improve note\n    agent: ui-reviewer\n    description: Old description\n    schedules:\n      - schedule: '0 9 * * 1'\n`;
  const r = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": DESIGN, "modules/library/manifest.yaml": libraryManifest } });
  const update = (description: string) => ({ kind: "routine_def", key: "improve_note", routine: { title: "Improve note", description, schedules: [{ schedule: "0 9 * * 1" }] } });
  expect((await r.change(update("Library description"))).kind).toBe("ok");
  expect(await r.manifest()).toMatchObject({ routines: { improve_note: { agent: "ui-reviewer", description: "Library description" } } });
  expect(await r.manifest("design")).toMatchObject({ routines: { "ui-reviewer-improve_note": { description: "d" } } });
  expect(await r.at("modules/library/manifest.yaml")).not.toContain("ui-reviewer-improve_note");

  // The full key still edits the module's prefixed routine.
  expect((await r.change({ kind: "routine_def", key: "ui-reviewer-improve_note", delete: true })).kind).toBe("ok");
  expect(await r.manifest("design")).not.toHaveProperty("routines.ui-reviewer-improve_note");
  expect(await r.manifest()).toMatchObject({ routines: { improve_note: { description: "Library description" } } });

  // A bare library key another agent owns is refused, never rerouted to the module's prefixed routine.
  const foreign = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": DESIGN, "modules/library/manifest.yaml": libraryManifest.replace("agent: ui-reviewer", "agent: inbox-agent") } });
  const moduleBefore = await foreign.at("modules/design/manifest.yaml");
  const answer = await foreign.change(update("Change it"));
  expect(refusal(answer)).toBe("bad_routine");
  expect(answer.why).toContain("inbox-agent");
  expect(await foreign.at("modules/design/manifest.yaml")).toBe(moduleBefore);
}, 120_000);

const refused: { title: string; changes: unknown[]; code: string; files?: Record<string, string | Uint8Array>; exec?: string[] }[] = [
  { title: "an empty change list with no legacy manifest to migrate", changes: [], code: "bad_args" },
  { title: "another agent's skill list", changes: [{ kind: "skills", agent: "someone-else", add: ["library.a"] }], code: "not_yourself" },
  { title: "a skill the library does not have", changes: [{ kind: "skills", add: ["library.ghost"] }], code: "bad_skills" },
  { title: "a skill of another module", changes: [{ kind: "skills", add: ["design.ui-review"] }], code: "bad_skills" },
  { title: "a skill file with no frontmatter", changes: [{ kind: "skill", name: "n", text: "no frontmatter" }], code: "bad_skill" },
  { title: "a skill file with broken frontmatter", changes: [{ kind: "skill", name: "n", text: "---\ndescription: [unclosed\n---\nbody" }], code: "bad_skill" },
  { title: "deleting a routine that is not there", changes: [{ kind: "routine_def", key: "gone", delete: true }], code: "bad_routine" },
  { title: "an executable file in the library", changes: [ADD_SKILL], code: "library_unreadable", files: { "modules/library/manifest.yaml": STALE, "modules/library/run.sh": "x" }, exec: ["modules/library/run.sh"] },
  { title: "a binary file in the library", changes: [ADD_SKILL], code: "library_unreadable", files: { "modules/library/manifest.yaml": STALE, "modules/library/a.bin": Uint8Array.from([0xff, 0xfe, 0x00]) } },
  { title: "a legacy library routine whose schedule cannot be expressed as cron", changes: [ADD_SKILL], code: "bad_library", files: { "modules/library/module.yaml": "name: library\ndescription: The agents' own skills and routines.\nroutines:\n  sweep:\n    title: Sweep\n    agent: ui-reviewer\n    description: Sweep, then close this task.\n    schedules:\n      - schedule: every other Tuesday at 9\n" } },
];
// A refusal leaves the repository as it was, so the rows that need no files of their own share one rig.
test("a library change is refused: another agent's list, a skill that is not the library's, a bad skill file, deleting a routine that is not there", async () => {
  const r = await libraryRig();
  for (const row of refused.filter((x) => !x.files)) expect([row.title, refusal(await r.change(...row.changes))]).toEqual([row.title, row.code]);
}, 90_000);
for (const row of refused.filter((x) => x.files)) {
  test(`a library change is refused: ${row.title}`, async () => {
    const r = await libraryRig({ files: row.files ?? {}, ...(row.exec ? { exec: row.exec } : {}) });
    expect(refusal(await r.change(...row.changes))).toBe(row.code);
  }, 60_000);
}

test("a routine the caller's own module declares is edited there, not duplicated in the library", async () => {
  const routine = (description: string) => ({ kind: "routine_def", key: "improve_note", routine: { title: "Improve UI Reviewer", description, schedules: [{ schedule: "0 20 * * 1" }] } });
  const r = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": DESIGN } });
  expect((await r.change(routine("Read the taste skill."))).kind).toBe("ok");
  // The routine stays in `design`; the library's own `requires` is not written into it, and the library is not created.
  const design = await r.manifest("design");
  expect(design).toMatchObject({ name: "design", routines: { "ui-reviewer-improve_note": { agent: "ui-reviewer", description: "Read the taste skill." } } });
  expect(design).not.toHaveProperty("agent_skills");
  await expect(r.tree()).resolves.toEqual([""]);
  // A key the module does not declare is a new library routine.
  expect((await r.change({ kind: "routine_def", key: "improve", routine: { title: "Improve", description: "d" } })).kind).toBe("ok");
  expect(await r.manifest()).toMatchObject({ routines: { "ui-reviewer-improve": { agent: "ui-reviewer" } } });
  // A bare key in the caller's own module does not take precedence over the prefixed routine that chose that module.
  const collided = await libraryRig({
    module: "design",
    files: { "modules/design/manifest.yaml": DESIGN.replace("routines:\n", "routines:\n  improve_note: { title: Bare, agent: ui-reviewer, description: Bare, schedules: [{ schedule: '0 9 * * 1' }] }\n") },
  });
  expect((await collided.change(routine("Prefixed"))).kind).toBe("ok");
  expect(await collided.manifest("design")).toMatchObject({
    routines: { improve_note: { description: "Bare" }, "ui-reviewer-improve_note": { description: "Prefixed" } },
  });
  // A module that lists a library skill is not held to the library's own skill folder when its routine is edited.
  const listed = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": DESIGN.replace("agents:\n", "agent_skills:\n  ui-reviewer: [library.owner-taste]\nagents:\n") } });
  expect((await listed.change(routine("d"))).kind).toBe("ok");
  expect(await listed.manifest("design")).toMatchObject({ agent_skills: { "ui-reviewer": ["library.owner-taste"] } });
  // A caller with no local module, or the library module itself, always lands in the library.
  for (const module of [undefined, "library"]) {
    const plain = await libraryRig({ ...(module ? { module } : {}), files: { "modules/design/manifest.yaml": DESIGN } });
    expect((await plain.change(routine("d"))).kind).toBe("ok");
    expect(await plain.manifest()).toMatchObject({ routines: { "ui-reviewer-improve_note": { agent: "ui-reviewer" } } });
  }
}, 120_000);

test("a routine of a module with no manifest is a library routine, and a manifest that is not YAML is refused, never sent to the library", async () => {
  const none = await libraryRig({ module: "design" });
  expect((await none.change({ kind: "routine_def", key: "improve_note", routine: { title: "I", description: "d" } })).kind).toBe("ok");
  expect(await none.manifest()).toMatchObject({ routines: { "ui-reviewer-improve_note": { agent: "ui-reviewer" } } });
  const broken = await libraryRig({ module: "design", files: { "modules/design/manifest.yaml": "name: [unclosed" } });
  expect(refusal(await broken.change({ kind: "routine_def", key: "improve_note", routine: { title: "I", description: "d" } }))).toBe("bad_module");
  expect(await broken.tree()).toEqual([""]);
}, 90_000);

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
async function instanceRepo(files: Record<string, string | Uint8Array>, exec: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "lib-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const remotes = join(dir, "codehost-local");
  mkdirSync(remotes);
  const seed = join(dir, "seed");
  await git(dir, "init", "-q", "-b", "main", seed);
  await Bun.write(join(seed, "VERSION"), "v0\n");
  for (const [path, text] of Object.entries(files)) await Bun.write(join(seed, path), text);
  for (const path of exec) await Bun.spawn(["chmod", "+x", join(seed, path)]).exited;
  await git(seed, "add", "-A");
  await git(seed, "commit", "-q", "-m", "base");
  const inst = join(remotes, "instance.git");
  await git(dir, "clone", "-q", "--bare", seed, inst);
  return { dir, remotes, inst, base: await git(dir, "--git-dir", inst, "rev-parse", "main") };
}

type WriteRecord = Parameters<ReviewHook>[0]["write"];
async function rig(opts: { files?: Record<string, string | Uint8Array>; exec?: string[]; review?: (r: { write: WriteRecord }) => Promise<{ decision: "approve"; reason: string }>; holderTools?: string[] } = {}) {
  // One world at a time: a test that rigs again closes the one before.
  await w?.close();
  const { dir, remotes, inst, base } = await instanceRepo(opts.files ?? {}, opts.exec);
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
    codePush({ store: x.core.store, git: gitCache(dir, codeHost), codeHost, facts: openPrFacts(codeHost), scope: { ...scope, ...publish }, pin }).executor;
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
  expect(manifest).toMatchObject({ core: "^3.0.0", agent_skills: { "fleet-steward": ["library.owner-taste"] } });
}, 60_000);

test("a pin of a local module whose direct commit holds a binary file is refused: the review reads text only", async () => {
  const r = await rig({ files: { "modules/notes/manifest.yaml": MANIFEST, "modules/notes/skills/tidy/SKILL.md": NOTE_SKILL("Keep notes short.") } });
  const { x, dir, inst, base } = r;
  await x.db.owner.pool.query("insert into core.modules (workspace_id, name, tier, digest, state, source) values ($1, 'notes', 'local', 'd', 'loaded', $2)", [x.ws, JSON.stringify({ repo: "local/instance", path: "modules/notes", sha: base, digest: "d" })]);
  const steward = await x.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await x.tx((t) => grant(t, steward, "code", "pin_module"));
  const clone = join(dir, "clone");
  await git(dir, "clone", "-q", inst, clone);
  await Bun.write(join(clone, "modules/notes/bin.dat"), Uint8Array.from([0xff, 0xfe, 0x00, 0x01]));
  await git(clone, "add", "-A");
  await git(clone, "commit", "-qm", "fix: a binary");
  await git(clone, "push", "-q", "origin", "HEAD:main");
  const got: { r?: { kind: string; code?: string } } = {};
  x.bodies.set(steward, async (ctx: AttemptCtx) => {
    if (got.r) return {};
    got.r = (await ctx.tool("pin", { connection: "code", tool: "pin_module", args: { name: "notes" } })) as never;
    return {};
  });
  await x.settled(await x.task(steward));
  await until("the pin answers", async () => got.r, 30_000);
  expect(got.r).toMatchObject({ kind: "refused", code: "binary_in_review" });
}, 90_000);

test("two git caches over one directory never fetch the same repository together", async () => {
  const { dir, remotes } = await instanceRepo({});
  const codeHost = codeHostFor({ local: localCodeHost(remotes) });
  const first = gitCache(dir, codeHost);
  // Waiting for the first fetch to go idle before constructing the second cache covers queue-map eviction.
  expect((await first.fetch("local/instance")).defaultBranch).toBe("main");
  const caches = [first, gitCache(dir, codeHost)];
  const fetched = await Promise.all(Array.from({ length: 12 }, (_, i) => caches[i % 2]!.fetch("local/instance")));
  expect(fetched.every((f) => f.defaultBranch === "main")).toBe(true);
});

const MANIFEST = "protocol: 2\nversion: 1.0.0\ncore: ^3.0.0\nname: notes\ntitle: Notes\ndescription: The agents' notes.\nagents:\n  scribe: { name: Scribe, description: Keeps the notes. }\n";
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

const KIT_MANIFEST = (granted: string[], skills: string[]) => `protocol: 2
version: 1.0.0
core: ^3.0.0
name: kit
title: Kit
description: A local module.
agents:
  a:
    name: A
    description: Keeps the notes.
    skills: [${skills.join(", ")}]
    connections:
      c: [${granted.map((t) => JSON.stringify(t)).join(", ")}]
connections:
  c:
    transport: { kind: http, base: "https://vendor.test/api", auth: { kind: none } }
    tools: { read: [one, two] }
`;
const KIT_TIDY = "---\nname: tidy\ndescription: Keeps notes tidy.\n---\nKeep notes short.\n";
const KIT_WRITES = "---\nname: writes\ndescription: Writes through two.\ntools: [c.two]\n---\nWrite through the second tool.\n";
const KIT_ROUTINE = (description: string) => `protocol: 2
version: 1.0.0
core: ^3.0.0
name: kit
title: Kit
description: A local module.
agents:
  a:
    name: A
    description: Keeps the notes.
    skills: [kit.tidy]
    connections:
      c: [one]
routines:
  a-improve_note:
    title: Improve notes
    agent: a
    description: ${description}
    schedules: [{ schedule: "0 9 * * 1" }]
connections:
  c:
    transport: { kind: http, base: "https://vendor.test/api", auth: { kind: none } }
    tools: { read: [one, two] }
`;

/** An instance world this file ends after its test. */
async function pinWorld(files: Record<string, string>, review?: ReviewHook) {
  const p = await instanceWorld(files, review ? { review } : {});
  cleanup.push(p.close);
  w = p.h;
  return p;
}

/** The row a pin leaves. */
const moduleRow = async (h: HostWorld, name: string) => (await h.q("select state, enabled, source from core.modules where workspace_id = $1 and name = $2", [h.ws, name]))[0];

/** Loads `name` at `sha` and pins it, as the owner's own save does before the module runs. */
async function pinAt(h: HostWorld, inst: string, name: string, sha: string) {
  const fetched = await h.host.localDigest(name, sha, inst);
  if ("refused" in fetched) throw new Error(fetched.refused);
  await h.q("insert into core.modules (workspace_id, name, tier, digest, state, why) values ($1, $2, 'local', $3, 'refused', 'pinned: loading') on conflict do nothing", [h.ws, name, fetched.digest]);
  const cur = (await h.core.settings.read(h.ws, [{ kind: "module", module: name }]))[0];
  expect(await h.core.settings.ownerSave(h.ws, h.ownerId, [{ subject: { kind: "module", module: name }, value: { on: true, source: { repo: "local/instance", path: `modules/${name}`, sha, digest: fetched.digest } }, base: cur?.rev ?? 0 }], "board")).toMatchObject({ revision: expect.any(String) });
  await h.host.converge();
  return fetched;
}

test("a pin at a revision the loader refuses leaves the local module running at its previous pin, while a valid revision pins and loads", async () => {
  const { h, inst, root, base: a, commit } = await pinWorld({
    "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy"]),
    "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
    "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
  });

  // The module is loaded and pinned at A.
  const fetched = await pinAt(h, inst, "kit", a);
  const row = () => moduleRow(h, "kit");
  expect(await row()).toMatchObject({ state: "loaded", enabled: true, source: { sha: a } });
  expect(h.host.registry.modules.get("kit")?.dir).toBe(fetched.dir);

  // B adds a skill whose tool the agent is not granted: the loader refuses it, so the pin must not move.
  await commit({
    "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy", "kit.writes"]),
    "modules/kit/skills/writes/SKILL.md": KIT_WRITES,
  }, "B");

  const steward = await h.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await h.tx((t) => grant(t, steward, "code", "pin_module"));
  const answers: ToolResult[] = [];
  let pinName = "kit";
  h.bodies.set(steward, async (ctx: AttemptCtx) => {
    answers.push(await ctx.tool("pin", { connection: "code", tool: "pin_module", args: { name: pinName } }));
    return {};
  });
  const pin = async (name = "kit") => {
    pinName = name;
    const n = answers.length;
    const task = await h.task(steward);
    await h.settled(task);
    return await until("the pin answers", async () => answers[n], 30_000);
  };
  const refused = await pin();
  expect(refused).toMatchObject({ kind: "failed", error: expect.stringContaining("agent a lists skill kit.writes, which calls c.two: grant a that tool under connections, or drop the skill") });
  expect(await row()).toMatchObject({ state: "loaded", enabled: true, source: { sha: a } });
  expect(h.host.registry.modules.get("kit")?.dir).toBe(fetched.dir);

  // C grants the tool: the pin lands and the module loads the new files.
  const c = await commit({ "modules/kit/manifest.yaml": KIT_MANIFEST(["one", "two"], ["kit.tidy", "kit.writes"]) }, "C");
  expect(await pin()).toMatchObject({ kind: "ok", result: { module: "kit", commit: c } });
  const stored = await row();
  expect(stored).toMatchObject({ state: "loaded", enabled: true, source: { sha: c } });
  const cDigest = String((await h.q("select source->>'digest' as digest from core.modules where workspace_id = $1 and name = 'kit'", [h.ws]))[0]?.digest ?? "");
  const cDir = join(root, "local", "kit", cDigest.slice("sha256:".length), "module");
  await h.host.converge();
  await until("the module loads at C", async () => (h.host.registry.modules.get("kit")?.dir === cDir ? true : undefined), 30_000);
  expect(h.host.registry.modules.get("kit")?.dir).toBe(cDir);
  expect((await h.q("select g.connection || '.' || g.tool as t from core.grants g join core.agents a on a.workspace_id = g.workspace_id and a.id = g.agent_id where g.workspace_id = $1 and a.key = 'a' order by 1", [h.ws])).map((r) => r.t)).toEqual(["c.one", "c.two"]);

  // E adds a worker whose entry is missing: the loader's build check refuses the pin, so C keeps running.
  await commit({ "modules/kit/manifest.yaml": `${KIT_MANIFEST(["one", "two"], ["kit.tidy", "kit.writes"])}worker: { entry: src/main.ts }\n` }, "E");
  expect(await pin()).toMatchObject({ kind: "failed", error: expect.stringContaining("build failed") });
  expect(await row()).toMatchObject({ state: "loaded", enabled: true, source: { sha: c } });
  expect(h.host.registry.modules.get("kit")?.dir).toBe(cDir);

  // F adds the worker's entry: the pin lands and the module loads its worker.
  const f = await commit({ "modules/kit/src/main.ts": "export default {};\n" }, "F");
  expect(await pin()).toMatchObject({ kind: "ok", result: { module: "kit", commit: f } });
  expect(await row()).toMatchObject({ state: "loaded", enabled: true, source: { sha: f } });
  expect(h.host.registry.modules.get("kit")?.bundle).toBeString();

  // A first pin of a module the loader refuses leaves no placeholder row and saves no pin.
  await commit({
    "modules/broken/manifest.yaml": `protocol: 2
version: 1.0.0
core: ^3.0.0
name: broken
title: Broken
description: A new local module.
agents:
  b:
    name: B
    description: Keeps notes.
    skills: [broken.writes]
    connections:
      broken_c: ["one"]
connections:
  broken_c:
    transport: { kind: http, base: "https://vendor.test/api", auth: { kind: none } }
    tools: { read: [one, two] }
`,
    "modules/broken/agents/b/AGENTS.md": "# B\n\nKeep notes.\n",
    "modules/broken/skills/writes/SKILL.md": "---\nname: writes\ndescription: Writes through two.\ntools: [broken_c.two]\n---\nWrite through the second tool.\n",
  }, "D");
  expect(await pin("broken")).toMatchObject({ kind: "failed", error: expect.stringContaining("agent b lists skill broken.writes, which calls broken_c.two: grant b that tool under connections, or drop the skill") });
  expect(await h.q("select 1 from core.modules where workspace_id = $1 and name = 'broken'", [h.ws])).toEqual([]);
}, 120_000);

const SHARED_MANIFEST = (name: string, connections: string[]) => `protocol: 2
version: 1.0.0
core: ^3.0.0
name: ${name}
title: ${name}
description: A local module.
agents:
  ${name}-bot:
    name: ${name} bot
    description: Keeps notes.
connections:
${connections.map((c) => `  ${c}:\n    transport: { kind: http, base: "https://vendor.test/api", auth: { kind: none } }\n    tools: { read: [one] }`).join("\n")}
`;

test("two pins claiming the same connection are serialized with admission: the second is refused before its source moves", async () => {
  const { h, inst, base: a, commit } = await pinWorld({
    "modules/alpha/manifest.yaml": SHARED_MANIFEST("alpha", ["alpha_c"]),
    "modules/alpha/agents/alpha-bot/AGENTS.md": "# Alpha bot\n\nKeep notes.\n",
    "modules/beta/manifest.yaml": SHARED_MANIFEST("beta", ["beta_c"]),
    "modules/beta/agents/beta-bot/AGENTS.md": "# Beta bot\n\nKeep notes.\n",
  });
  const alphaA = await pinAt(h, inst, "alpha", a);
  const betaA = await pinAt(h, inst, "beta", a);
  expect(h.host.registry.modules.get("alpha")?.dir).toBe(alphaA.dir);
  expect(h.host.registry.modules.get("beta")?.dir).toBe(betaA.dir);
  // Both modules claim the same connection at their next revision.
  const b = await commit({
    "modules/alpha/manifest.yaml": SHARED_MANIFEST("alpha", ["alpha_c", "shared"]),
    "modules/beta/manifest.yaml": SHARED_MANIFEST("beta", ["beta_c", "shared"]),
  }, "B");
  const startPin = async (key: string, name: string) => {
    const agent = await h.tx((t) => createAgent(t, { key, name: key, model: "m" }));
    await h.tx((t) => grant(t, agent, "code", "pin_module"));
    let answer: ToolResult | undefined;
    h.bodies.set(agent, async (ctx: AttemptCtx) => {
      answer = await ctx.tool("pin", { connection: "code", tool: "pin_module", args: { name } });
      return {};
    });
    const task = await h.task(agent);
    await h.settled(task);
    return await until(`the ${name} pin answers`, async () => answer, 30_000);
  };
  const results = await Promise.all([startPin("pinner-alpha", "alpha"), startPin("pinner-beta", "beta")]);
  const won = results.find((r) => r.kind === "ok");
  const lost = results.find((r) => r.kind === "failed");
  expect(won).toMatchObject({ kind: "ok", result: { commit: b } });
  expect(lost).toMatchObject({ kind: "failed", error: expect.stringContaining("connection shared belongs to module") });
  const winner = won?.kind === "ok" && won.result && typeof won.result === "object" && "module" in won.result ? String(won.result.module) : "";
  const loser = winner === "alpha" ? "beta" : "alpha";
  expect(await moduleRow(h, winner)).toMatchObject({ state: "loaded", enabled: true, source: { sha: b } });
  expect(await moduleRow(h, loser)).toMatchObject({ state: "loaded", enabled: true, source: { sha: a } });
  expect(h.host.registry.modules.get(loser)?.dir).toBe(loser === "alpha" ? alphaA.dir : betaA.dir);
  // A later pass keeps the refused module at its previous pin.
  await h.host.converge();
  expect(await moduleRow(h, loser)).toMatchObject({ source: { sha: a } });
}, 120_000);

/** Answers one tool call for `agent` on a fresh task. */
async function toolCall(h: HostWorld, agent: AgentId, tool: "pin_module" | "library_change", args: unknown): Promise<ToolResult> {
  let answer: ToolResult | undefined;
  h.bodies.set(agent, async (ctx: AttemptCtx) => {
    answer = await ctx.tool(tool, { connection: "code", tool, args });
    return {};
  });
  await h.settled(await h.task(agent));
  return await until(`the ${tool} answers`, async () => answer, 30_000);
}

test("a pin of a local module whose running-pin commit is gone is reviewed from the empty tree, pins at main, and still checks staleness", async () => {
  const missing = "deadbeef".repeat(5);
  const moved = "badc0ffe".repeat(5);
  const reviewRef: { mutate: (() => Promise<void>) | undefined } = { mutate: undefined };
  const { h, inst, base: a, commit } = await pinWorld(
    {
      "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy"]),
      "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
      "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
      "agents/a.md": "Keep notes clean.\n",
    },
    async () => {
      const mutate = reviewRef.mutate;
      reviewRef.mutate = undefined;
      if (mutate) await mutate();
      return { decision: "approve", reason: "test" };
    },
  );
  await pinAt(h, inst, "kit", a);
  const b = await commit({
    "modules/kit/skills/tidy/SKILL.md": "---\nname: tidy\ndescription: Keeps notes tidy.\n---\nKeep notes short. Date every entry.\n",
    "agents/a.md": "Keep notes clean. Date every entry.\n",
  }, "B");
  // The module runs a pin the instance repository no longer holds.
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);

  // The drift check still compares the module instead of dropping it, using the empty tree as the baseline.
  const drift = await h.core.pinDrift!(h.ws, ["kit"]);
  expect(drift?.get("kit")).toMatchObject({ from: missing, removed: false, files: expect.arrayContaining(["modules/kit/manifest.yaml", "modules/kit/skills/tidy/SKILL.md", "agents/a.md"]) });

  const steward = await h.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await h.tx((t) => grant(t, steward, "code", "pin_module"));
  const pinned = await toolCall(h, steward, "pin_module", { name: "kit" });
  expect(pinned).toMatchObject({ kind: "ok", result: { module: "kit", commit: b } });
  const [write] = await h.q("select args, state from core.writes where workspace_id = $1 and connection = 'code' and tool = 'pin_module' order by created_at desc, id desc limit 1", [h.ws]);
  expect(write).toMatchObject({ state: "delivered", args: { name: "kit", sha: b, from: missing } });
  const change = String(write?.args?.change ?? "");
  expect(change).not.toMatch(/^\+/);
  expect(change).toContain(`The running-pin commit ${missing} is unavailable in the instance repository`);
  expect(change).toContain("reviewed from the empty tree");
  expect(change).toContain("+++ b/modules/kit/manifest.yaml");
  expect(change).toContain("+++ b/modules/kit/skills/tidy/SKILL.md");
  expect(change).toContain("+Keep notes short. Date every entry.");
  expect(change).toContain("+++ b/agents/a.md");
  expect(change).toContain("+Keep notes clean. Date every entry.");
  expect(await moduleRow(h, "kit")).toMatchObject({ state: "loaded", enabled: true, source: { sha: b } });

  // Main holds the same content the module runs and the running pin is missing again: the empty-tree change still lists the
  // module's files, so the pin is reviewed and delivered instead of reporting nothing to pin.
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);
  const same = await toolCall(h, steward, "pin_module", { name: "kit" });
  expect(same).toMatchObject({ kind: "ok", result: { module: "kit", commit: b } });
  const [again] = await h.q("select args from core.writes where workspace_id = $1 and connection = 'code' and tool = 'pin_module' order by created_at desc, id desc limit 1", [h.ws]);
  expect(again?.args?.from).toBe(missing);
  expect(String(again?.args?.change ?? "")).toContain("+++ b/modules/kit/manifest.yaml");
  expect(await moduleRow(h, "kit")).toMatchObject({ source: { sha: b } });

  // The running pin moves after prepare: the send compares against the real missing pin and refuses.
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);
  reviewRef.mutate = async () => {
    await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", moved]);
  };
  const stale = await toolCall(h, steward, "pin_module", { name: "kit" });
  expect(stale).toMatchObject({ kind: "failed", error: expect.stringContaining("was pinned again") });
  expect(await moduleRow(h, "kit")).toMatchObject({ source: { sha: moved } });
}, 120_000);

test("a library change on a local module whose running-pin commit is gone lands and pins from the empty tree, and refuses if the pin moves", async () => {
  const missing = "0badf00d".repeat(5);
  const moved = "beefcafe".repeat(5);
  const reviewRef: { mutate: (() => Promise<void>) | undefined } = { mutate: undefined };
  const { h, inst, base: a, commit } = await pinWorld(
    {
      "modules/kit/manifest.yaml": KIT_ROUTINE("Old description"),
      "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
      "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
      "agents/a.md": "Keep notes clean.\n",
    },
    async () => {
      const mutate = reviewRef.mutate;
      reviewRef.mutate = undefined;
      if (mutate) await mutate();
      return { decision: "approve", reason: "test" };
    },
  );
  await pinAt(h, inst, "kit", a);
  await commit({
    "modules/kit/skills/tidy/SKILL.md": "---\nname: tidy\ndescription: Keeps notes tidy.\n---\nKeep notes short. Date every entry.\n",
    "agents/a.md": "Keep notes clean. Date every entry.\n",
  }, "B");
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);

  const writer = AgentId.parse((await h.q("select id from core.agents where workspace_id = $1 and key = 'a'", [h.ws]))[0]?.id);
  await h.tx((t) => grant(t, writer, "code", "library_change"));
  const routine = (description: string) => ({ changes: [{ kind: "routine_def", key: "improve_note", routine: { title: "Improve notes", description, schedules: [{ schedule: "0 9 * * 1" }] } }], why: "the routine description moved" });

  const landed = await toolCall(h, writer, "library_change", routine("Read the taste skill."));
  expect(landed.kind).toBe("ok");
  expect(landed).not.toMatchObject({ result: { not_applied: expect.anything() } });
  const landedCommit = landed.kind === "ok" && typeof landed.result === "object" && landed.result !== null && "commit" in landed.result ? String(landed.result.commit) : "";
  expect(landedCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(await moduleRow(h, "kit")).toMatchObject({ state: "loaded", enabled: true, source: { sha: landedCommit } });
  const [write] = await h.q("select args, state from core.writes where workspace_id = $1 and connection = 'code' and tool = 'library_change' order by created_at desc, id desc limit 1", [h.ws]);
  expect(write).toMatchObject({ state: "delivered", args: { name: "kit", expected: landedCommit, from: missing } });
  const change = String(write?.args?.change ?? "");
  expect(change).not.toMatch(/^\+/);
  expect(change).toContain(`The running-pin commit ${missing} is unavailable in the instance repository`);
  expect(change).toContain("reviewed from the empty tree");
  expect(change).toContain("+++ b/modules/kit/skills/tidy/SKILL.md");
  expect(change).toContain("+Keep notes short. Date every entry.");
  expect(change).toContain("Read the taste skill.");
  expect(change).toContain("+++ b/agents/a.md");
  expect(change).toContain("+Keep notes clean. Date every entry.");

  // The running pin moves after prepare: the send rebuilds against the real running pin and refuses.
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);
  reviewRef.mutate = async () => {
    await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", moved]);
  };
  const stale = await toolCall(h, writer, "library_change", routine("Read the taste skill, twice."));
  expect(stale).toMatchObject({ kind: "failed", error: expect.stringContaining("was pinned again") });
  expect(await moduleRow(h, "kit")).toMatchObject({ source: { sha: moved } });
  const [prepared] = await h.q("select args from core.writes where workspace_id = $1 and connection = 'code' and tool = 'library_change' and args->>'from' = $2 order by created_at desc, id desc limit 1", [h.ws, missing]);
  expect(prepared?.args?.from).toBe(missing);
  expect(String(prepared?.args?.change ?? "")).toContain(`The running-pin commit ${missing} is unavailable in the instance repository`);
}, 120_000);

const LEGACY_LIBRARY = `name: library
title: Library
description: The agents' own skills and routines.
routines:
  a-improve_note:
    title: Improve notes
    agent: a
    description: Read the notes, then improve them.
    schedules:
      - cron: '0 9 * * 1'
        label: morning
`;

test("a library_change on a legacy-only library lands a protocol 2 manifest with its routines, drops module.yaml, and pins", async () => {
  const { h, inst, base: a, at } = await pinWorld({
    "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy"]),
    "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
    "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
    "modules/library/module.yaml": LEGACY_LIBRARY,
  });
  await pinAt(h, inst, "kit", a);
  const writer = AgentId.parse((await h.q("select id from core.agents where workspace_id = $1 and key = 'a'", [h.ws]))[0]?.id);
  await h.tx((t) => grant(t, writer, "code", "library_change"));
  const landed = await toolCall(h, writer, "library_change", {
    changes: [
      { kind: "skill", name: "owner-taste", text: SKILL },
      { kind: "skills", add: ["library.owner-taste"] },
    ],
    why: "the owner corrected me twice",
  });
  expect(landed.kind).toBe("ok");
  expect(landed).not.toMatchObject({ result: { not_applied: expect.anything() } });
  const landedCommit = landed.kind === "ok" && typeof landed.result === "object" && landed.result !== null && "commit" in landed.result ? String(landed.result.commit) : "";
  expect(landedCommit).toMatch(/^[0-9a-f]{40}$/);
  // The landing commit replaces module.yaml with the protocol 2 manifest and keeps the legacy routine.
  const manifest = Bun.YAML.parse((await at("modules/library/manifest.yaml")) ?? "") as Record<string, unknown>;
  expect(manifest).toMatchObject({
    protocol: 2,
    name: "library",
    title: "Library",
    description: "The agents' own skills and routines.",
    routines: { "a-improve_note": { title: "Improve notes", agent: "a", description: "Read the notes, then improve them.", schedules: [{ schedule: "0 9 * * 1", label: "morning" }] } },
    requires: ["kit"],
    agent_skills: { a: ["library.owner-taste"] },
  });
  expect(await at("modules/library/module.yaml")).toBeUndefined();
  expect(await at("modules/library/skills/owner-taste/SKILL.md")).toBeString();
  // The module loads and pins at the landing commit.
  expect(await moduleRow(h, "library")).toMatchObject({ state: "loaded", enabled: true, source: { sha: landedCommit } });
  expect(h.host.registry.modules.has("library")).toBe(true);
}, 120_000);

test("an empty library_change on a legacy-only library lands a protocol 2 manifest, drops module.yaml, and pins", async () => {
  const { h, inst, base: a, at } = await pinWorld({
    "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy"]),
    "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
    "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
    "modules/library/module.yaml": "name: library\ndescription: The agents' own skills and routines.\n",
  });
  await pinAt(h, inst, "kit", a);
  const writer = AgentId.parse((await h.q("select id from core.agents where workspace_id = $1 and key = 'a'", [h.ws]))[0]?.id);
  await h.tx((t) => grant(t, writer, "code", "library_change"));
  const landed = await toolCall(h, writer, "library_change", { changes: [], why: "migrate the legacy library manifest" });
  expect(landed.kind).toBe("ok");
  expect(landed).not.toMatchObject({ result: { not_applied: expect.anything() } });
  const landedCommit = landed.kind === "ok" && typeof landed.result === "object" && landed.result !== null && "commit" in landed.result ? String(landed.result.commit) : "";
  expect(landedCommit).toMatch(/^[0-9a-f]{40}$/);
  const manifest = Bun.YAML.parse((await at("modules/library/manifest.yaml")) ?? "") as Record<string, unknown>;
  expect(manifest).toMatchObject({
    protocol: 2,
    version: "1.0.0",
    core: "^3.0.0",
    name: "library",
    title: "Library",
    description: "The agents' own skills and routines.",
  });
  expect(await at("modules/library/module.yaml")).toBeUndefined();
  // The module loads and pins at the landing commit.
  expect(await moduleRow(h, "library")).toMatchObject({ state: "loaded", enabled: true, source: { sha: landedCommit } });
  expect(h.host.registry.modules.has("library")).toBe(true);
}, 120_000);

test("a local module removed from main while its running-pin commit is gone still raises a drift incident", async () => {
  const missing = "c0ffee00".repeat(5);
  const { h, inst, base: a, remove } = await pinWorld({
    "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy"]),
    "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
    "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
  });
  await pinAt(h, inst, "kit", a);
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);
  await h.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await remove(["modules/kit"], "remove kit");

  const drift = await h.core.pinDrift!(h.ws, ["kit"]);
  expect(drift?.get("kit")).toMatchObject({ from: missing, files: [], removed: true });

  const run: IncidentPort = (_ws, fn) => h.tx(fn);
  await checkPinDrift({ store: h.core.store, ws: h.ws, run, drift: (names) => h.core.pinDrift!(h.ws, names) });
  const tasks = await h.q("select t.title, t.body from core.tasks t join core.task_markers m on m.workspace_id = t.workspace_id and m.task_id = t.id where t.workspace_id = $1 and m.marker = 'incident:core:modules|drift:kit'", [h.ws]);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ title: "The local module kit is gone from the instance's main but still runs" });
  expect(String(tasks[0]?.body ?? "")).toContain("no longer has modules/kit/");
}, 120_000);

test("a pin of a local module whose whole snapshot is larger than one review call binds the full change and its digest, and still pins", async () => {
  const missing = "deadbeef".repeat(5);
  const big = `---\nname: big\ndescription: A long skill.\n---\n${`${"x".repeat(60)}\n`.repeat(4_500)}`;
  const { h, inst, base: a, commit } = await pinWorld({
    "modules/kit/manifest.yaml": KIT_ROUTINE("Old description").replace("skills: [kit.tidy]", "skills: [kit.tidy, kit.big]"),
    "modules/kit/agents/a/AGENTS.md": "# A\n\nKeep notes.\n",
    "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
    "modules/kit/skills/big/SKILL.md": big,
  });
  await pinAt(h, inst, "kit", a);
  const b = await commit({ "modules/kit/skills/tidy/SKILL.md": KIT_TIDY.replace("Keep notes short.", "Keep notes short. Date every entry.") }, "B");
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);

  const steward = await h.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await h.tx((t) => grant(t, steward, "code", "pin_module"));
  const pinned = await toolCall(h, steward, "pin_module", { name: "kit" });
  expect(pinned).toMatchObject({ kind: "ok", result: { module: "kit", commit: b } });
  const [write] = await h.q("select args from core.writes where workspace_id = $1 and connection = 'code' and tool = 'pin_module' order by created_at desc, id desc limit 1", [h.ws]);
  const change = String(write?.args?.change ?? "");
  expect(change.length).toBeGreaterThan(150_000);
  expect(write?.args?.change_digest).toBe(createHash("sha256").update(change).digest("hex"));
  expect(await moduleRow(h, "kit")).toMatchObject({ state: "loaded", enabled: true, source: { sha: b } });

  // A library change on the same gone pin binds the whole snapshot (files and change) and pins at the landed commit too.
  await h.q("update core.modules set source = jsonb_set(source, '{sha}', to_jsonb($3::text)) where workspace_id = $1 and name = $2", [h.ws, "kit", missing]);
  const writer = AgentId.parse((await h.q("select id from core.agents where workspace_id = $1 and key = 'a'", [h.ws]))[0]?.id);
  await h.tx((t) => grant(t, writer, "code", "library_change"));
  const landed = await toolCall(h, writer, "library_change", { changes: [{ kind: "routine_def", key: "improve_note", routine: { title: "Improve notes", description: "d", schedules: [{ schedule: "0 9 * * 1" }] } }], why: "test" });
  expect(landed.kind).toBe("ok");
  const landedCommit = landed.kind === "ok" && typeof landed.result === "object" && landed.result !== null && "commit" in landed.result ? String(landed.result.commit) : "";
  expect(landedCommit).toMatch(/^[0-9a-f]{40}$/);
  const [lw] = await h.q("select args from core.writes where workspace_id = $1 and connection = 'code' and tool = 'library_change' order by created_at desc, id desc limit 1", [h.ws]);
  const lchange = String(lw?.args?.change ?? "");
  expect(lchange.length).toBeGreaterThan(150_000);
  expect(lw?.args?.change_digest).toBe(createHash("sha256").update(lchange).digest("hex"));
  expect(await moduleRow(h, "kit")).toMatchObject({ state: "loaded", enabled: true, source: { sha: landedCommit } });
}, 120_000);

test("a pin whose whole change is past the review budget is refused instead of reviewed by a prefix", async () => {
  const missing = "deadbeef".repeat(5);
  const huge = `${"y".repeat(80)}\n`.repeat(26_000);
  const { h, base: a } = await pinWorld({
    "modules/kit/manifest.yaml": KIT_MANIFEST(["one"], ["kit.tidy"]),
    "modules/kit/skills/tidy/SKILL.md": KIT_TIDY,
    "modules/kit/skills/huge/SKILL.md": huge,
  });
  await h.q("insert into core.modules (workspace_id, name, tier, digest, state, why, source) values ($1, 'kit', 'local', $2, 'refused', 'test', $3::jsonb)", [h.ws, "sha256:" + "0".repeat(64), JSON.stringify({ repo: "local/instance", path: "modules/kit", sha: missing, digest: "sha256:" + "0".repeat(64) })]);
  const steward = await h.tx((t) => createAgent(t, { key: "fleet-steward", name: "Steward", model: "m", settler: true }));
  await h.tx((t) => grant(t, steward, "code", "pin_module"));
  const refused = await toolCall(h, steward, "pin_module", { name: "kit" });
  expect(refused).toMatchObject({ kind: "refused", code: "too_large_to_review" });
  expect(await h.q("select 1 from core.writes where workspace_id = $1 and tool = 'pin_module'", [h.ws])).toHaveLength(0);
  expect(a).toMatch(/^[0-9a-f]{40}$/);
}, 120_000);
