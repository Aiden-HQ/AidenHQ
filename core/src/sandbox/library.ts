import { MANIFEST_HEADER, MODULE_API, parseManifest, Routine } from "@aidenhq/core-sdk";
import { z } from "zod";
import { isMap, type Refusal, refuse, type TreeEntry } from "../kinds/index.ts";
import { cronProblem } from "../schedule/index.ts";
import { scheduleCrons } from "./module-yaml-schedule.ts";

// `code.library_change`: an agent's change to its own skills and routines, the kinds `skill`, `skills` and
// `routine_def`, as a module proposal against the instance's local module `library` (propose.ts is the one path that changes
// module files). The files are built here from the module as it is at the instance's main; the AI reviewer reads the write.
// A routine an agent's own module already declares (a seeded "Improve <name>", its key `<agent>-<key>`) is edited in that
// module's manifest instead: writing it to the library would leave the original in place and compile as a duplicate.

const SkillId = z.string().regex(/^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9-]*$/);
export const LIBRARY = "library";
/** Whether a snapshot came back as a refusal. */
export const refused = (v: unknown): v is Refusal => z.object({ kind: z.literal("refused") }).safeParse(v).success;
const SKILL_MAX = 20_000;
// Existing manifest keys may exceed the cap for new routines, but stay safely below the schedules key index limit.
const EXISTING_ROUTINE_KEY_MAX = 2_000;
const NEW_ROUTINE_KEY_MAX = 40;
/** The manifest key a routine_def names in `module`: an exact key in the library, an explicit `<caller>-...` key in the
 * caller's module, else the caller's joined `<caller>-<key>`. */
function routineKey(routines: Record<string, unknown>, callerKey: string, key: string, module: string): string {
  if (module === LIBRARY) return Object.hasOwn(routines, key) ? key : `${callerKey}-${key}`;
  return key.startsWith(`${callerKey}-`) && Object.hasOwn(routines, key) ? key : `${callerKey}-${key}`;
}
const Change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("skill"), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/), text: z.string().min(1).max(SKILL_MAX) }),
  z.strictObject({ kind: z.literal("skills"), agent: z.string().optional(), add: z.array(SkillId).max(50).optional(), remove: z.array(SkillId).max(50).optional() }),
  // The manifest's routine key allows `_`; a bare library key and its joined `<agent>-<key>` are both addressable.
  z.strictObject({ kind: z.literal("routine_def"), key: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/).max(EXISTING_ROUTINE_KEY_MAX), routine: z.record(z.string(), z.unknown()).optional(), delete: z.literal(true).optional() }),
]);
export const LibraryArgs = z.strictObject({ changes: z.array(Change).max(10), why: z.string().min(1).max(1000) });
const Frontmatter = z.looseObject({ name: z.string().optional(), description: z.string().trim().min(1).refine((d) => !d.includes("\n"), "one line") });

/** Whether these bytes are strict UTF-8 text (a binary file does not survive being rewritten as text). */
export const isText = (b: Buffer) => { try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; } };

/** The module's regular files as text, by path inside it; undefined when it has none yet. */
export function filesOf(entries: TreeEntry[] | undefined, dir = `modules/${LIBRARY}`): Record<string, string> | Refusal | undefined {
  if (!entries) return undefined;
  const out: Record<string, string> = {};
  for (const e of entries) {
    // Text in plain files only: a binary file or an executable would not survive being rewritten as text.
    if (e.bytes && (e.mode !== "100644" || !isText(e.bytes))) return refuse("library_unreadable", `${dir}/${e.path} is not a plain text file: fix it in the instance repository first`);
    // The proposal replaces the whole folder: a file left out here would be deleted, so a partial snapshot is refused.
    if (!e.bytes) return refuse("library_unreadable", `${dir}/${e.path} could not be read whole (not a regular file, or the folder is too large): fix it in the instance repository first`);
    // The plan is generated into PLAN.md from each proposal's own text.
    if (e.path !== "PLAN.md") out[e.path] = e.bytes.toString("utf8");
  }
  return out;
}

const text = (v: Record<string, unknown>) => Bun.YAML.stringify(v, null, 2);
// Only a range made for older majors (one a kernel of an earlier major wrote) is replaced: a range naming this kernel's major or
// a newer one stays, so a library that needs a newer AidenHQ is still refused, saying so.
const olderOnly = (core: string) => core.split(" || ").every((t) => Number(t.replace(/^\^/, "").split(".")[0]) < Number(MODULE_API.split(".")[0]));
const withHeader = (m: Record<string, unknown>) => ({
  ...m,
  protocol: MANIFEST_HEADER.protocol,
  version: typeof m.version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(m.version) ? m.version : MANIFEST_HEADER.version,
  core: typeof m.core === "string" && !olderOnly(m.core) ? m.core : MANIFEST_HEADER.core,
});

const issueText = (error: z.ZodError): string =>
  error.issues
    .map((issue) => {
      const at = issue.path.map(String).join(".") || "routine";
      if (issue.code === "unrecognized_keys") return `${at}: unknown key${issue.keys.length === 1 ? "" : "s"} ${issue.keys.join(", ")}`;
      return `${at}: ${issue.message}`;
    })
    .join("; ");

/** A legacy `module.yaml` routine as a protocol 2 routine, or the refusal naming the field that cannot be expressed. */
function moduleYamlRoutine(at: string, key: string, value: Record<string, unknown>): { routine: Record<string, unknown> } | Refusal {
  const routine: Record<string, unknown> = { ...value };
  if (value.schedules === null) delete routine.schedules;
  if (value.schedules !== undefined && value.schedules !== null) {
    if (!Array.isArray(value.schedules)) return refuse("bad_library", `${at} routine ${key} schedules must be a list: fix it in the instance repository first`);
    const schedules: unknown[] = [];
    for (const [i, schedule] of value.schedules.entries()) {
      if (!isMap(schedule)) return refuse("bad_library", `${at} routine ${key} schedule ${i + 1} must be a map: fix it in the instance repository first`);
      const entry: Record<string, unknown> = { ...schedule };
      if (entry.timezone === null) delete entry.timezone;
      if (entry.label === null) delete entry.label;
      if ("cron" in entry) {
        if ("schedule" in entry) return refuse("bad_library", `${at} routine ${key} schedule ${i + 1} names both cron and schedule: keep one as schedule`);
        if (typeof entry.cron !== "string") return refuse("bad_library", `${at} routine ${key} schedule ${i + 1} cron must be a cron line: fix it in the instance repository first`);
        entry.schedule = entry.cron;
        delete entry.cron;
      }
      const when = entry.schedule;
      if (typeof when !== "string" || cronProblem(when) === undefined) {
        schedules.push(entry);
        continue;
      }
      const converted = scheduleCrons(when);
      if ("error" in converted) return refuse("bad_library", `${at} routine ${key} schedule ${i + 1} cannot be expressed in the protocol 2 manifest: ${JSON.stringify(when)} can't be said as cron (${converted.error})`);
      const label = typeof entry.label === "string" && entry.label ? entry.label : undefined;
      const bare = { ...entry };
      if (typeof entry.label === "string") delete bare.label;
      for (const [n, cron] of converted.crons.entries()) {
        const next = converted.crons.length > 1 ? `${label ?? "schedule"}#${n + 1}` : label;
        schedules.push({ ...bare, schedule: cron, ...(next === undefined ? {} : { label: next }) });
      }
    }
    routine.schedules = schedules;
  }
  const parsed = Routine.safeParse(routine);
  if (!parsed.success) return refuse("bad_library", `${at} routine ${key} cannot be expressed in the protocol 2 manifest: ${issueText(parsed.error)}`);
  return { routine };
}

/** A legacy `module.yaml` library as the protocol 2 manifest that replaces it; every routine and field must map. */
function moduleYamlLibrary(source: Record<string, unknown>): { manifest: Record<string, unknown> } | Refusal {
  const at = `modules/${LIBRARY}/module.yaml`;
  if (source.name !== undefined && source.name !== LIBRARY) {
    return refuse("bad_library", `${at} names ${typeof source.name === "string" ? source.name : "no module"}, not ${LIBRARY}: fix it in the instance repository first`);
  }
  let routines: Record<string, unknown> | undefined;
  if (source.routines !== undefined && source.routines !== null) {
    if (!isMap(source.routines)) return refuse("bad_library", `${at} routines must be a map of routine key to routine: fix it in the instance repository first`);
    routines = {};
    for (const [key, value] of Object.entries(source.routines)) {
      if (!isMap(value)) return refuse("bad_library", `${at} routine ${key} must be a map: fix it in the instance repository first`);
      const converted = moduleYamlRoutine(at, key, value);
      if (!("routine" in converted)) return converted;
      routines[key] = converted.routine;
    }
  }
  const rest = { ...source };
  delete rest.routines;
  const manifest = withHeader({
    ...rest,
    name: LIBRARY,
    title: source.title ?? "Library",
    description: source.description ?? "The agents' own skills and routines.",
    ...(routines && Object.keys(routines).length ? { routines } : {}),
  });
  const parsed = parseManifest(manifest, "local");
  if (!parsed.ok) return refuse("bad_library", `${at} cannot be expressed in the protocol 2 manifest: ${parsed.errors.join("; ").slice(0, 500)}`);
  return { manifest };
}

/** The module's files (`module`, the library unless a routine's declaring module) with the caller's changes applied, or the refusal naming what is wrong. */
export function applyLibrary(existing: Record<string, string> | undefined, caller: { key: string; module: string | null }, args: z.infer<typeof LibraryArgs>, module: string = LIBRARY): { files: Record<string, string>; plan: string } | Refusal {
  const files = { ...(existing ?? {}) };
  let manifest: Record<string, unknown>;
  let parsed: unknown;
  try {
    parsed = files["manifest.yaml"] === undefined ? undefined : Bun.YAML.parse(files["manifest.yaml"]);
  } catch {
    return refuse("bad_library", `modules/${module}/manifest.yaml is not YAML: fix it in the instance repository first`);
  }
  // Only the library may be created here: a local module already exists (its manifest declares the routine being edited).
  if (!isMap(parsed) && module !== LIBRARY) return refuse("bad_module", `modules/${module}/manifest.yaml is missing: fix it in the instance repository first`);
  let migrated: Record<string, unknown> | undefined;
  if (parsed === undefined && module === LIBRARY && files["module.yaml"] !== undefined) {
    let source: unknown;
    try {
      source = Bun.YAML.parse(files["module.yaml"]);
    } catch {
      return refuse("bad_library", `modules/${LIBRARY}/module.yaml is not YAML: fix it in the instance repository first`);
    }
    if (!isMap(source)) return refuse("bad_library", `modules/${LIBRARY}/module.yaml is not a map: fix it in the instance repository first`);
    const converted = moduleYamlLibrary(source);
    if (!("manifest" in converted)) return converted;
    migrated = converted.manifest;
    delete files["module.yaml"];
  }
  if (!args.changes.length && !migrated) return refuse("bad_args", "changes is empty: an empty list only migrates a legacy library (modules/library/module.yaml with no manifest.yaml)");
  // The library's manifest is the kernel's own: a header it lacks, or a range only for older majors (written by a kernel of an
  // older major), is this kernel's; its own version and any other range are kept.
  manifest =
    migrated ??
    (isMap(parsed) ? (module === LIBRARY ? withHeader(parsed) : parsed) : { ...MANIFEST_HEADER, name: LIBRARY, title: "Library", description: "The agents' own skills and routines." });
  const routines = isMap(manifest.routines) ? { ...manifest.routines } : {};
  const added = isMap(manifest.agent_skills) ? { ...manifest.agent_skills } : {};
  const lines: string[] = migrated ? ["migrated the legacy module.yaml to manifest.yaml"] : [];
  for (const ch of args.changes) {
    // Skills live in the library's folder only; a routine may be edited in its declaring module.
    if (ch.kind !== "routine_def" && module !== LIBRARY) return refuse("bad_module", `${ch.kind} is a library change: modules/${module} declares only the routine`);
    if (ch.kind === "skill") {
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(ch.text);
      // The loader's own reading of the frontmatter: text that does not parse as YAML is no skill.
      const head = ((): unknown => {
        try {
          return fm ? Bun.YAML.parse(fm[1] ?? "") : undefined;
        } catch {
          return undefined;
        }
      })();
      const meta = Frontmatter.safeParse(head);
      if (!meta.success) return refuse("bad_skill", "a skill's SKILL.md opens with frontmatter holding a one-line description");
      if (meta.data.name !== undefined && meta.data.name !== ch.name) return refuse("bad_skill", "the SKILL.md name must be the skill's name");
      files[`skills/${ch.name}/SKILL.md`] = ch.text.endsWith("\n") ? ch.text : `${ch.text}\n`;
      lines.push(`skill library.${ch.name}`);
    } else if (ch.kind === "skills") {
      if (ch.agent !== undefined && ch.agent !== "" && ch.agent !== caller.key) return refuse("not_yourself", `skills: \`agent\` is your own key (${caller.key})`);
      const list = Array.isArray(added[caller.key]) ? added[caller.key] : [];
      const have = new Set(z.array(z.string()).catch([]).parse(list));
      // Only the library's own skills: another module's skill names tools the agent may not hold, which only that module's own declaration checks.
      const foreign = (ch.add ?? []).find((id) => !id.startsWith(`${LIBRARY}.`));
      if (foreign) return refuse("bad_skills", `${foreign} is not a library skill: another module's skills are on its agents' lists only through that module`);
      for (const id of ch.add ?? []) have.add(id);
      for (const id of ch.remove ?? []) have.delete(id);
      if (!(ch.add?.length || ch.remove?.length)) return refuse("bad_skills", "skills: add or remove at least one skill");
      if (have.size) added[caller.key] = [...have].sort();
      else delete added[caller.key];
      lines.push(`skills for ${caller.key}`);
    } else {
      const full = routineKey(routines, caller.key, ch.key, module);
      const isExisting = Object.hasOwn(routines, full);
      const had = routines[full];
      if ((ch.delete === true) === (ch.routine !== undefined)) return refuse("bad_routine", "routine_def: a routine, or delete: true");
      // An existing key is edited in place; a new one is the caller's.
      if (isExisting && !(isMap(had) && had.agent === caller.key)) {
        const owner = isMap(had) && had.agent !== undefined ? String(had.agent) : "another agent";
        return refuse("bad_routine", `routine ${full} belongs to ${owner}`);
      }
      if (ch.delete) {
        if (!isExisting) return refuse("bad_routine", `there is no routine ${full}`);
        delete routines[full];
      } else {
        if (!isExisting && ch.key.length > NEW_ROUTINE_KEY_MAX) return refuse("bad_args", `routine_def: a new routine key is at most ${NEW_ROUTINE_KEY_MAX} characters`);
        routines[full] = { ...ch.routine, agent: caller.key };
      }
      lines.push(`routine ${full}`);
    }
  }
  // Every skill the list names from the library exists in it after these changes. Only the library's own skills are checked:
  // another module's agent_skills name library skills that live in the library's folder, not the one being edited here.
  if (module === LIBRARY) {
    const ids = new Set(Object.keys(files).flatMap((f) => /^skills\/([^/]+)\/SKILL\.md$/.exec(f)?.[1] ?? []));
    for (const list of Object.values(added)) for (const id of z.array(z.string()).catch([]).parse(list)) if (id.startsWith(`${LIBRARY}.`) && !ids.has(id.slice(LIBRARY.length + 1))) return refuse("bad_skills", `${id} is not a skill of the library`);
  }
  if (Object.keys(routines).length) manifest.routines = routines;
  else delete manifest.routines;
  if (Object.keys(added).length) manifest.agent_skills = added;
  else delete manifest.agent_skills;
  // A routine runs its agent of another module: the library requires that module (the caller's own module declares its own routine).
  if (module === LIBRARY && caller.module !== null && caller.module !== LIBRARY && Object.values(routines).some((r) => isMap(r) && r.agent === caller.key)) {
    const requires = z.array(z.string()).catch([]).parse(manifest.requires);
    manifest.requires = [...new Set([...requires, caller.module])];
  }
  files["manifest.yaml"] = text(manifest);
  return { files, plan: `${args.why}\n\nChanges by ${caller.key}: ${lines.join(", ")}.` };
}

/** The module a `routine_def` key resolves to: an existing library key named exactly, an explicit `<caller key>-...` key
 * in the caller's module, else the caller's joined `<caller key>-<key>` when its module declares it, else the library for a
 * new one. A manifest that is not YAML is refused rather than sent to the wrong module, where a routine would be duplicated.
 * The library's file is its `manifest.yaml`, or its pre-protocol-2 `module.yaml` when no manifest exists. */
export function routineModule(caller: { key: string; module: string | null }, key: string, callerManifest: string | undefined, libraryFile: { path: string; text: string } | undefined): string | Refusal {
  if (!caller.module || caller.module === LIBRARY) return LIBRARY;
  // No manifest, no local module: nothing declares the routine, so it is a new library routine.
  let callerRoutines: Record<string, unknown> | undefined;
  if (callerManifest !== undefined) {
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(callerManifest);
    } catch {
      return refuse("bad_module", `modules/${caller.module}/manifest.yaml is not YAML: fix it in the instance repository first`);
    }
    callerRoutines = isMap(parsed) && isMap(parsed.routines) ? parsed.routines : undefined;
  }
  let libraryRoutines: Record<string, unknown> | undefined;
  if (libraryFile !== undefined) {
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(libraryFile.text);
    } catch {
      return refuse("bad_library", `${libraryFile.path} is not YAML: fix it in the instance repository first`);
    }
    libraryRoutines = isMap(parsed) && isMap(parsed.routines) ? parsed.routines : undefined;
  }
  // An existing library key wins over the caller module's prefixed routine; its full key still selects the module routine.
  if (libraryRoutines && Object.hasOwn(libraryRoutines, key)) return LIBRARY;
  if (callerRoutines && Object.hasOwn(callerRoutines, routineKey(callerRoutines, caller.key, key, caller.module))) return caller.module;
  return LIBRARY;
}
