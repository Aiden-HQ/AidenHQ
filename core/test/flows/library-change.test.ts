import { expect, test } from "bun:test";
import { applyLibrary, filesOf, LibraryArgs, proposalRefusal, routineModule } from "../../src/sandbox/index.ts";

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
